import { createHash, randomUUID } from "node:crypto";
import {
  GetAccountCommand,
  ListEmailIdentitiesCommand,
  SendBulkEmailCommand,
  SendEmailCommand,
  SESv2Client,
  type BulkEmailEntryResult,
  type ListEmailIdentitiesCommandOutput,
  type SendBulkEmailCommandOutput,
  type SendEmailCommandOutput,
} from "@aws-sdk/client-sesv2";
import { fromTemporaryCredentials } from "@aws-sdk/credential-providers";
import { normalizeSendingDomain } from "@/lib/domain-core";
import { asciiMailbox, buildSmtpMimeMessage } from "@/lib/email-delivery";
import { normalizeEmailAddress } from "@/lib/email-core";
import { withinJsonByteLimit } from "@/lib/json-bounds";
import {
  AWS_SES_MAX_INLINE_DELAY_MS,
  AWS_SES_QUOTA_REFRESH_MS,
  awsSesQuotaScopeHash,
  awsSesReservationKey,
  parseAwsSesQuotaSnapshot,
  safeAwsSesRecipientsPerSecond,
  type AwsSesQuotaGuard,
  type AwsSesQuotaSnapshot,
} from "@/lib/aws-ses-quota";
import type { ProviderAwsSesConfiguration } from "@/lib/outbound-provider-configuration";
import {
  defineOutboundProviderAdapter,
  OUTBOUND_PROVIDER_CATALOG,
  type OutboundDeliveryMessage,
  type OutboundProviderAdapter,
  type OutboundProviderEvent,
} from "@/lib/outbound-provider-core";
import { OutboundDeliveryError } from "@/lib/worker-core";

export const AWS_SES_MAX_BULK_ENTRIES = 50;
export const AWS_SES_MAX_EVENT_BYTES = 512 * 1024;
export const AWS_SES_MESSAGE_ID_TAG = "paperboy_message_id";

type AwsSesCommand =
  | GetAccountCommand
  | ListEmailIdentitiesCommand
  | SendBulkEmailCommand
  | SendEmailCommand;

export type AwsSesClient = {
  destroy?: () => void;
  send: (command: AwsSesCommand) => Promise<unknown>;
};

/** What Amazon last said an account may send, for each account and region. */
export type AwsSesQuotaCache = Map<
  string,
  { expiresAt: number; snapshot: AwsSesQuotaSnapshot }
>;

type AwsSesAdapterInput = {
  client?: AwsSesClient;
  configuration: ProviderAwsSesConfiguration;
  now?: () => Date;
  /** Give adapters that are made one after another the same one. */
  quotaCache?: AwsSesQuotaCache;
  quotaGuard?: AwsSesQuotaGuard;
  sleep?: (delayMs: number) => Promise<void>;
};

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const TRANSIENT_BULK_STATUSES = new Set([
  "ACCOUNT_DAILY_QUOTA_EXCEEDED",
  "ACCOUNT_THROTTLED",
  "TRANSIENT_FAILURE",
]);
const TRANSIENT_ERROR_NAMES = new Set([
  "InternalServiceError",
  "ServiceUnavailableException",
  "ThrottlingException",
  "TimeoutError",
  "TooManyRequestsException",
]);
// SES refused PaperBoy's account, not the email, so the email waits for a fix.
const ACCOUNT_ERROR_REASONS = new Map([
  ["NotFoundException", "The Amazon SES configuration set does not exist in this AWS account and region."],
  ["AccountSuspendedException", "Amazon SES has suspended sending for this AWS account."],
  ["SendingPausedException", "Sending is paused for this Amazon SES account or configuration set."],
]);
const AWS_SES_IDENTITY_PAGE_SIZE = 1_000;
const AWS_SES_MAX_IDENTITY_PAGES = 100;

function isRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function safeProviderMessageId(value: unknown): string | null {
  return typeof value === "string" &&
    value.length > 0 &&
    value.length <= 1000 &&
    !/[\u0000-\u001f\u007f]/.test(value)
    ? value
    : null;
}

function safeProviderValue(value: unknown): string | null {
  return typeof value === "string" &&
    value.length > 0 &&
    value.length <= 128 &&
    /^[A-Za-z0-9 _./:-]+$/.test(value)
    ? value
    : null;
}

/**
 * Normalize To, CC, and BCC envelope addresses for SES quota accounting, retaining
 * order and duplicates. Throw a permanent invalid_envelope error for any invalid
 * address; display names belong in MIME, not the SES recipient list.
 */
function normalizedRecipients(message: OutboundDeliveryMessage): string[] {
  const recipients = [
    ...message.to,
    ...(message.cc ?? []),
    ...(message.bcc ?? []),
  ].map(normalizeEmailAddress);
  if (recipients.some((recipient) => !recipient)) {
    throw new OutboundDeliveryError({
      code: "invalid_envelope",
      reason: "The queued Amazon SES envelope is invalid.",
      retryable: false,
    });
  }
  return recipients as string[];
}

/**
 * Normalize only primary recipients, retaining order and duplicates so callers
 * can enforce SES's one-To-recipient contract independently of CC/BCC.
 * Throw a permanent invalid_envelope error if a primary address is invalid.
 */
function normalizedToRecipients(message: OutboundDeliveryMessage): string[] {
  const recipients = message.to.map(normalizeEmailAddress);
  if (recipients.some((recipient) => !recipient)) {
    throw new OutboundDeliveryError({
      code: "invalid_envelope",
      reason: "The queued Amazon SES envelope is invalid.",
      retryable: false,
    });
  }
  return recipients as string[];
}

function normalizedOptionalRecipients(addresses: readonly string[] | undefined): string[] {
  const recipients = (addresses ?? []).map(normalizeEmailAddress);
  if (recipients.some((recipient) => !recipient)) {
    throw new OutboundDeliveryError({
      code: "invalid_envelope",
      reason: "The queued Amazon SES envelope is invalid.",
      retryable: false,
    });
  }
  return recipients as string[];
}

function requireSesMessage(message: OutboundDeliveryMessage): void {
  if (message.deliveryMode !== "live" || message.provider !== "aws-ses") {
    throw new OutboundDeliveryError({
      code: "adapter_mode_mismatch",
      reason: "The Amazon SES adapter accepts only selected live SES messages.",
      retryable: false,
    });
  }
}

function sesError(error: unknown, now: Date): OutboundDeliveryError {
  if (error instanceof OutboundDeliveryError) return error;
  if (error && typeof error === "object") {
    const candidate = error as {
      $fault?: unknown;
      $metadata?: { httpStatusCode?: unknown };
      name?: unknown;
    };
    const status = candidate.$metadata?.httpStatusCode;
    const name = typeof candidate.name === "string" ? candidate.name : "";
    const hasHttpStatus = typeof status === "number" && Number.isInteger(status);
    // A limit that was reached is never about the email itself.
    const quotaThrottled =
      name === "LimitExceededException" ||
      name === "ThrottlingException" ||
      name === "TooManyRequestsException" ||
      status === 429;
    const retryable =
      TRANSIENT_ERROR_NAMES.has(name) ||
      status === 429 ||
      (hasHttpStatus && status >= 500);
    if (quotaThrottled || retryable) {
      return new OutboundDeliveryError({
        code: quotaThrottled
          ? "aws_ses_quota_throttled"
          : "aws_ses_temporary_error",
        ...(quotaThrottled
          ? {
              consumeAttempt: false,
              retryAt: new Date(now.getTime() + AWS_SES_QUOTA_REFRESH_MS),
            }
          : {}),
        reason: "Amazon SES could not accept the message temporarily.",
        retryable: true,
      });
    }
    const accountReason =
      ACCOUNT_ERROR_REASONS.get(name) ??
      (status === 401 || status === 403
        ? "Amazon SES refused PaperBoy's AWS credentials or their permissions."
        : undefined);
    if (accountReason) {
      return new OutboundDeliveryError({
        code: "aws_ses_account_rejected",
        reason: accountReason,
        retryable: true,
      });
    }
    if (hasHttpStatus || candidate.$fault === "client") {
      return new OutboundDeliveryError({
        code: "aws_ses_rejected",
        reason:
          "Amazon SES rejected the sender, recipient, or message.",
        retryable: false,
      });
    }
  }
  return new OutboundDeliveryError({
    code: "aws_ses_connection_error",
    reason: "Amazon SES could not be reached before delivery completed.",
    retryable: true,
  });
}

function accountQuota(value: unknown): unknown {
  return value && typeof value === "object"
    ? (value as { SendQuota?: unknown }).SendQuota
    : null;
}

function attachmentFingerprint(message: OutboundDeliveryMessage): string {
  const hash = createHash("sha256");
  hash.update(`${message.attachments.length}\0`);
  for (const attachment of message.attachments) {
    hash.update(`${Buffer.byteLength(attachment.filename, "utf8")}:`);
    hash.update(attachment.filename);
    hash.update("\0");
    hash.update(`${Buffer.byteLength(attachment.contentType, "utf8")}:`);
    hash.update(attachment.contentType);
    hash.update("\0");
    hash.update(`${attachment.content.byteLength}:`);
    hash.update(attachment.content);
    hash.update("\0");
  }
  return hash.digest("hex");
}

/**
 * Require 1-50 live SES messages with exactly one primary recipient each and no
 * CC/BCC, custom headers, or CID attachments. Entries must share the exact
 * sender, reply-to addresses, body-format presence, and ordered attachment
 * names/types/bytes. Violations throw permanent OutboundDeliveryError instances
 * before submission.
 */
function bulkCompatibility(messages: OutboundDeliveryMessage[]): string[] {
  if (messages.length < 1 || messages.length > AWS_SES_MAX_BULK_ENTRIES) {
    throw new OutboundDeliveryError({
      code: "aws_ses_invalid_batch",
      reason: `Amazon SES bulk sends require 1-${AWS_SES_MAX_BULK_ENTRIES} entries.`,
      retryable: false,
    });
  }
  const first = messages[0];
  if (!normalizeEmailAddress(first.from)) {
    throw new OutboundDeliveryError({
      code: "invalid_envelope",
      reason: "The queued Amazon SES envelope is invalid.",
      retryable: false,
    });
  }
  const firstReplyTo = normalizedOptionalRecipients(first.replyTo);
  const attachmentKey = attachmentFingerprint(first);
  for (const message of messages) {
    requireSesMessage(message);
    if (normalizedToRecipients(message).length !== 1) {
      throw new OutboundDeliveryError({
        code: "aws_ses_single_recipient_required",
        reason:
          "Amazon SES delivery requires one recipient per message so quotas, failures, and suppressions remain recipient-specific.",
        retryable: false,
      });
    }
    if (
      (message.cc ?? []).length > 0 ||
      (message.bcc ?? []).length > 0 ||
      Object.keys(message.headers ?? {}).length > 0 ||
      message.attachments.some((attachment) => attachment.contentId)
    ) {
      throw new OutboundDeliveryError({
        code: "aws_ses_incompatible_batch",
        reason:
          "Amazon SES bulk entries cannot carry cc, bcc, custom headers, or inline images; send those messages individually.",
        retryable: false,
      });
    }
    const replyTo = normalizedOptionalRecipients(message.replyTo);
    const sameReplyTo =
      replyTo.length === firstReplyTo.length &&
      replyTo.every((address, index) => address === firstReplyTo[index]);
    if (
      message.from !== first.from ||
      !sameReplyTo ||
      (message.html === null) !== (first.html === null) ||
      (message.text === null) !== (first.text === null) ||
      attachmentFingerprint(message) !== attachmentKey
    ) {
      throw new OutboundDeliveryError({
        code: "aws_ses_incompatible_batch",
        reason:
          "Amazon SES bulk entries must share one sender, reply-to list, body format, and attachment set.",
        retryable: false,
      });
    }
  }
  return firstReplyTo;
}

function clientFor(configuration: ProviderAwsSesConfiguration): AwsSesClient {
  const credentials =
    configuration.credentials.kind === "access-key"
      ? configuration.credentials.credentials
      : configuration.credentials.kind === "assume-role"
        ? fromTemporaryCredentials({
            clientConfig: { region: configuration.region },
            ...(configuration.credentials.sourceCredentials
              ? {
                  masterCredentials:
                    configuration.credentials.sourceCredentials,
                }
              : {}),
            params: {
              ...(configuration.credentials.externalId
                ? { ExternalId: configuration.credentials.externalId }
                : {}),
              RoleArn: configuration.credentials.roleArn,
              RoleSessionName: "paperboy-ses",
            },
          })
        : undefined;
  return new SESv2Client({
    ...(credentials ? { credentials } : {}),
    // The job tries again, with the quota in mind. The SDK would send another copy
    // straight away when only the answer was lost.
    maxAttempts: 1,
    region: configuration.region,
  }) as AwsSesClient;
}

function parseOccurredAt(value: unknown, fallback: Date): Date {
  if (
    typeof value !== "string" ||
    value.length > 64 ||
    /[\u0000-\u001f\u007f]/.test(value) ||
    !/(?:Z|[+-][0-9]{2}:[0-9]{2})$/.test(value)
  ) {
    return fallback;
  }
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? fallback : date;
}

function eventEnvelope(payload: unknown): {
  event: Record<string, unknown>;
  eventTypeOverride: string | null;
  providerEventId: string | null;
} {
  if (!isRecord(payload)) {
    throw new TypeError("Amazon SES provider events must be JSON objects.");
  }
  if (payload.Type === "Notification") {
    if (
      typeof payload.Message !== "string" ||
      payload.Message.length === 0 ||
      Buffer.byteLength(payload.Message, "utf8") > AWS_SES_MAX_EVENT_BYTES
    ) {
      throw new TypeError("Amazon SNS notification content is invalid.");
    }
    let event: unknown;
    try {
      event = JSON.parse(payload.Message);
    } catch {
      throw new TypeError("Amazon SNS notification content is not JSON.");
    }
    if (!isRecord(event)) {
      throw new TypeError("Amazon SNS notification content is invalid.");
    }
    return {
      event,
      eventTypeOverride: null,
      providerEventId: safeProviderMessageId(payload.MessageId),
    };
  }
  if (payload.source === "aws.ses" && isRecord(payload.detail)) {
    const eventBridgeTypes: Record<string, string> = {
      "Email Bounced": "Bounce",
      "Email Complaint Received": "Complaint",
      "Email Delivered": "Delivery",
      "Email Delivery Delayed": "DeliveryDelay",
    };
    const detailType =
      typeof payload["detail-type"] === "string"
        ? payload["detail-type"]
        : "";
    return {
      event: payload.detail,
      eventTypeOverride: Object.hasOwn(eventBridgeTypes, detailType)
        ? eventBridgeTypes[detailType]
        : null,
      providerEventId: safeProviderMessageId(payload.id),
    };
  }
  return { event: payload, eventTypeOverride: null, providerEventId: null };
}

function tagValue(tags: unknown, name: string): string | null {
  if (!isRecord(tags) || !Object.hasOwn(tags, name)) return null;
  const value = tags[name];
  if (typeof value === "string") return value;
  return Array.isArray(value) && typeof value[0] === "string"
    ? value[0]
    : null;
}

function eventRecipients(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return [
    ...new Set(
      value.flatMap((entry) => {
        if (!isRecord(entry)) return [];
        const normalized = normalizeEmailAddress(entry.emailAddress);
        return normalized ? [normalized] : [];
      }),
    ),
  ];
}

function directProviderEventId(
  event: Record<string, unknown>,
  detail: Record<string, unknown> | null,
): string {
  const explicit = safeProviderMessageId(detail?.feedbackId);
  if (explicit) return explicit;
  if (!withinJsonByteLimit(event, AWS_SES_MAX_EVENT_BYTES)) {
    throw new TypeError("Amazon SES provider event is too large.");
  }
  let encoded: string;
  try {
    encoded = JSON.stringify(event);
  } catch {
    throw new TypeError("Amazon SES provider event is not serializable.");
  }
  if (Buffer.byteLength(encoded, "utf8") > AWS_SES_MAX_EVENT_BYTES) {
    throw new TypeError("Amazon SES provider event is too large.");
  }
  return createHash("sha256").update(encoded).digest("hex");
}

export function mapAwsSesEvent(input: {
  payload: unknown;
  receivedAt: Date;
}): OutboundProviderEvent[] {
  if (
    !(input.receivedAt instanceof Date) ||
    !Number.isFinite(input.receivedAt.getTime())
  ) {
    throw new TypeError("Amazon SES provider event receipt time is invalid.");
  }
  const envelope = eventEnvelope(input.payload);
  const event = envelope.event;
  const mail = event.mail;
  if (!isRecord(mail)) {
    throw new TypeError("Amazon SES provider event mail metadata is invalid.");
  }
  const eventType =
    (typeof event.eventType === "string" ? event.eventType : null) ??
    (typeof event.notificationType === "string"
      ? event.notificationType
      : null) ??
    envelope.eventTypeOverride;
  const mapping = {
    Bounce: "bounced",
    Complaint: "complained",
    Delivery: "delivered",
    DeliveryDelay: "deferred",
  } as const;
  if (!eventType || !Object.hasOwn(mapping, eventType)) return [];

  const providerMessageId = safeProviderMessageId(mail.messageId);
  if (!providerMessageId) {
    throw new TypeError("Amazon SES provider message ID is invalid.");
  }
  const messageIdCandidate =
    tagValue(mail.tags, AWS_SES_MESSAGE_ID_TAG) ??
    tagValue(event.tags, AWS_SES_MESSAGE_ID_TAG);
  const messageId =
    messageIdCandidate && UUID_PATTERN.test(messageIdCandidate)
      ? messageIdCandidate.toLowerCase()
      : null;
  const detailName =
    eventType === "Bounce"
      ? "bounce"
      : eventType === "Complaint"
        ? "complaint"
        : eventType === "Delivery"
          ? "delivery"
          : "deliveryDelay";
  const detail = isRecord(event[detailName]) ? event[detailName] : null;
  // Somebody took the message out of their spam folder: the opposite of a complaint.
  if (eventType === "Complaint" && detail?.complaintFeedbackType === "not-spam") return [];
  const occurredAt = parseOccurredAt(
    detail?.timestamp ?? mail.timestamp,
    input.receivedAt,
  );
  const data: Record<string, unknown> = {
    provider: "aws-ses",
    provider_event: eventType,
  };
  const bounceType = safeProviderValue(detail?.bounceType);
  const bounceSubType = safeProviderValue(detail?.bounceSubType);
  const delayType = safeProviderValue(detail?.delayType);
  if (bounceType) data.bounce_type = bounceType;
  if (bounceSubType) data.bounce_subtype = bounceSubType;
  if (delayType) data.delay_type = delayType;

  const suppressionRecipients =
    eventType === "Complaint"
      ? eventRecipients(detail?.complainedRecipients)
      : eventType === "Bounce" && detail?.bounceType === "Permanent"
        ? eventRecipients(detail.bouncedRecipients)
        : [];
  const reason = eventType === "Complaint" ? "complained" : "bounced";

  return [
    {
      data,
      messageId,
      occurredAt,
      providerEventId:
        envelope.providerEventId ?? directProviderEventId(event, detail),
      providerMessageId,
      ...(suppressionRecipients.length > 0
        ? {
            suppressions: suppressionRecipients.map((email) => ({
              email,
              reason,
            })),
          }
        : {}),
      type: mapping[eventType as keyof typeof mapping],
    },
  ];
}

function bulkFailure(
  results: BulkEmailEntryResult[],
  expectedCount: number,
  failedAt: Date,
): OutboundDeliveryError {
  const succeeded = results.filter((result) => result.Status === "SUCCESS");
  const failed = results.filter((result) => result.Status !== "SUCCESS");
  const countMismatch = results.length !== expectedCount;
  const partial = succeeded.length > 0 && (failed.length > 0 || countMismatch);
  if (countMismatch && !partial) {
    return new OutboundDeliveryError({
      code: "aws_ses_invalid_response",
      reason:
        "Amazon SES returned an unexpected number of bulk entry results; PaperBoy will not replay the batch.",
      retryable: false,
    });
  }
  const quotaDeferred =
    !partial &&
    failed.length > 0 &&
    failed.every(
      (result) =>
        result.Status === "ACCOUNT_DAILY_QUOTA_EXCEEDED" ||
        result.Status === "ACCOUNT_THROTTLED",
    );
  const retryable =
    !partial &&
    failed.length > 0 &&
    failed.every(
      (result) =>
        typeof result.Status === "string" &&
        TRANSIENT_BULK_STATUSES.has(result.Status),
    );
  return new OutboundDeliveryError({
    code: partial
      ? "aws_ses_partial_bulk_failure"
      : quotaDeferred
        ? "aws_ses_quota_throttled"
        : "aws_ses_bulk_rejected",
    ...(quotaDeferred
      ? {
          consumeAttempt: false,
          retryAt: new Date(failedAt.getTime() + AWS_SES_QUOTA_REFRESH_MS),
        }
      : {}),
    reason: partial
      ? "Amazon SES accepted only part of the bulk request; PaperBoy will not replay successful entries."
      : quotaDeferred
        ? "Amazon SES temporarily reported no safe recipient capacity."
        : "Amazon SES rejected the bulk request entries.",
    retryable,
  });
}

/**
 * Build the regional SES v2 adapter using an injected client or configured AWS
 * credentials. Single sends use raw MIME; compatible batches use SES templates.
 * An optional quota guard reserves recipient capacity before submission. Provider
 * errors become worker retry decisions, and connection tests expose safe account
 * and verified-domain metadata. Call close() when the adapter is no longer used.
 */
export function createAwsSesAdapter(
  input: AwsSesAdapterInput,
): OutboundProviderAdapter & { close: () => void } {
  const client = input.client ?? clientFor(input.configuration);
  const now = input.now ?? (() => new Date());
  const sleep =
    input.sleep ??
    ((delayMs: number) =>
      new Promise<void>((resolve) => setTimeout(resolve, delayMs)));
  const configurationSet = input.configuration.configurationSetName;
  const scopeHash = awsSesQuotaScopeHash(input.configuration);
  const quotas: AwsSesQuotaCache = input.quotaCache ?? new Map();

  async function getAccount() {
    const requestedAt = now();
    try {
      return (await client.send(new GetAccountCommand({}))) as {
        ProductionAccessEnabled?: boolean;
        SendQuota?: unknown;
        SendingEnabled?: boolean;
      };
    } catch (error) {
      throw sesError(error, requestedAt);
    }
  }

  async function verifiedDomains(): Promise<string[]> {
    const domains = new Set<string>();
    const seenTokens = new Set<string>();
    let nextToken: string | undefined;

    for (let page = 0; page < AWS_SES_MAX_IDENTITY_PAGES; page += 1) {
      const output = (await client.send(
        new ListEmailIdentitiesCommand({
          ...(nextToken ? { NextToken: nextToken } : {}),
          PageSize: AWS_SES_IDENTITY_PAGE_SIZE,
        }),
      )) as ListEmailIdentitiesCommandOutput;

      const identities = Array.isArray(output?.EmailIdentities)
        ? output.EmailIdentities
        : [];
      for (const identity of identities) {
        if (
          !identity ||
          identity.IdentityType !== "DOMAIN" ||
          identity.SendingEnabled !== true ||
          identity.VerificationStatus !== "SUCCESS"
        ) {
          continue;
        }
        const domain = normalizeSendingDomain(identity.IdentityName);
        if (domain) domains.add(domain);
      }

      const token =
        typeof output?.NextToken === "string" && output.NextToken.length > 0
          ? output.NextToken
          : null;
      if (!token) return [...domains].sort();
      if (seenTokens.has(token)) {
        throw new OutboundDeliveryError({
          code: "aws_ses_identity_pagination_invalid",
          reason: "Amazon SES repeated an email-identity pagination token.",
          retryable: true,
        });
      }
      seenTokens.add(token);
      nextToken = token;
    }

    throw new OutboundDeliveryError({
      code: "aws_ses_identity_limit_exceeded",
      reason: "Amazon SES returned too many email-identity pages.",
      retryable: true,
    });
  }

  async function quotaSnapshot(): Promise<AwsSesQuotaSnapshot> {
    const current = now();
    const known = quotas.get(scopeHash);
    if (known && current.getTime() < known.expiresAt) return known.snapshot;
    const output = await getAccount();
    const snapshot = parseAwsSesQuotaSnapshot(accountQuota(output), current);
    if (!snapshot) {
      throw new OutboundDeliveryError({
        code: "aws_ses_quota_unavailable",
        reason: "Amazon SES did not return usable sending quotas.",
        retryable: true,
      });
    }
    quotas.set(scopeHash, {
      expiresAt: current.getTime() + AWS_SES_QUOTA_REFRESH_MS,
      snapshot,
    });
    return snapshot;
  }

  async function reserve(
    messages: readonly OutboundDeliveryMessage[],
    snapshot: AwsSesQuotaSnapshot,
  ): Promise<void> {
    if (!input.quotaGuard) return;
    const recipientCount = messages.reduce(
      (count, message) => count + normalizedRecipients(message).length,
      0,
    );
    const reservation = await input.quotaGuard.reserve({
      now: now(),
      recipientCount,
      reservationKey: awsSesReservationKey(messages, randomUUID()),
      scopeHash,
      snapshot,
    });
    if ("retryAt" in reservation) {
      if (reservation.reason === "rate") {
        throw new OutboundDeliveryError({
          code: "aws_ses_rate_quota_deferred",
          consumeAttempt: false,
          reason:
            "Amazon SES send rate pacing deferred this message to a later queued retry.",
          retryAt: reservation.retryAt,
          retryable: true,
        });
      }
      throw new OutboundDeliveryError({
        code: "aws_ses_daily_quota_deferred",
        consumeAttempt: false,
        reason:
          "Amazon SES rolling quota has no safe recipient capacity; delivery remains queued.",
        retryAt: reservation.retryAt,
        retryable: true,
      });
    }
    if (reservation.delayMs > AWS_SES_MAX_INLINE_DELAY_MS) {
      throw new OutboundDeliveryError({
        code: "aws_ses_rate_quota_deferred",
        consumeAttempt: false,
        reason:
          "Amazon SES send rate pacing deferred this message to a later queued retry.",
        retryAt: reservation.scheduledAt,
        retryable: true,
      });
    }
    if (reservation.delayMs > 0) await sleep(reservation.delayMs);
  }

  const templateData = (message: OutboundDeliveryMessage) =>
    JSON.stringify({
      ...(message.html === null ? {} : { pb_html: message.html }),
      pb_subject: message.subject,
      ...(message.text === null ? {} : { pb_text: message.text }),
    });

  async function sendBulkChunk(
    messages: OutboundDeliveryMessage[],
    replyTo: string[],
  ) {
    const first = messages[0];
    const output = (await client.send(
      new SendBulkEmailCommand({
        BulkEmailEntries: messages.map((message) => ({
          Destination: { ToAddresses: normalizedRecipients(message) },
          ReplacementEmailContent: {
            ReplacementTemplate: {
              ReplacementTemplateData: templateData(message),
            },
          },
          ReplacementHeaders: [
            { Name: "X-PaperBoy-Message-ID", Value: message.id },
          ],
          ReplacementTags: [
            { Name: AWS_SES_MESSAGE_ID_TAG, Value: message.id },
          ],
        })),
        ...(configurationSet
          ? { ConfigurationSetName: configurationSet }
          : {}),
        DefaultContent: {
          Template: {
            Attachments: first.attachments.map((attachment) => ({
              ContentDisposition: "ATTACHMENT",
              ContentTransferEncoding: "BASE64",
              ContentType: attachment.contentType,
              FileName: attachment.filename,
              RawContent: attachment.content,
            })),
            TemplateContent: {
              ...(first.html === null ? {} : { Html: "{{pb_html}}" }),
              Subject: "{{pb_subject}}",
              ...(first.text === null ? {} : { Text: "{{pb_text}}" }),
            },
            TemplateData: templateData(first),
          },
        },
        FromEmailAddress: asciiMailbox(first.from),
        ...(replyTo.length > 0 ? { ReplyToAddresses: replyTo } : {}),
      }),
    )) as SendBulkEmailCommandOutput;
    const results = output?.BulkEmailEntryResults ?? [];
    if (
      results.length !== messages.length ||
      results.some((result) => result.Status !== "SUCCESS")
    ) {
      throw bulkFailure(results, messages.length, now());
    }
    return results.map((result) => {
      const providerMessageId = safeProviderMessageId(result.MessageId);
      if (!providerMessageId) {
        throw new OutboundDeliveryError({
          code: "aws_ses_invalid_response",
          reason:
            "Amazon SES accepted a bulk entry without a usable message ID.",
          retryable: false,
        });
      }
      return { providerMessageId };
    });
  }

  return defineOutboundProviderAdapter({
    capabilities: OUTBOUND_PROVIDER_CATALOG["aws-ses"].capabilities,
    close() {
      client.destroy?.();
    },
    async mapEvent(eventInput) {
      return mapAwsSesEvent(eventInput);
    },
    provider: "aws-ses",
    /**
     * Submit a validated live SES message with exactly one primary recipient.
     * CC/BCC use Destination fields; BCC is omitted from raw delivery MIME. Add
     * the PaperBoy correlation tag to SES EmailTags and return its safe receipt ID.
     * Routing, envelope, quota, and provider failures use OutboundDeliveryError.
     */
    async send(message) {
      requireSesMessage(message);
      const to = normalizedToRecipients(message);
      if (to.length !== 1) {
        throw new OutboundDeliveryError({
          code: "aws_ses_single_recipient_required",
          reason:
            "Amazon SES delivery requires one recipient per message so quotas, failures, and suppressions remain recipient-specific.",
          retryable: false,
        });
      }
      const cc = normalizedOptionalRecipients(message.cc);
      const bcc = normalizedOptionalRecipients(message.bcc);
      normalizedOptionalRecipients(message.replyTo);
      const envelopeFrom = normalizeEmailAddress(message.from);
      if (!envelopeFrom) {
        throw new OutboundDeliveryError({
          code: "invalid_envelope",
          reason: "The queued Amazon SES envelope is invalid.",
          retryable: false,
        });
      }
      const senderDomain = envelopeFrom.slice(envelopeFrom.lastIndexOf("@") + 1);
      const raw = await buildSmtpMimeMessage({
        ...message,
        date: now(),
        extraHeaders: { "X-PaperBoy-Message-ID": message.id },
        messageId: `<${message.id}@${senderDomain}>`,
      });
      if (input.quotaGuard) {
        await reserve([message], await quotaSnapshot());
      }
      try {
        const output = (await client.send(
          new SendEmailCommand({
            ...(configurationSet
              ? { ConfigurationSetName: configurationSet }
              : {}),
            Content: { Raw: { Data: raw } },
            Destination: {
              ...(cc.length > 0 ? { CcAddresses: cc } : {}),
              ...(bcc.length > 0 ? { BccAddresses: bcc } : {}),
              ToAddresses: to,
            },
            EmailTags: [
              { Name: AWS_SES_MESSAGE_ID_TAG, Value: message.id },
            ],
            FromEmailAddress: asciiMailbox(message.from),
          }),
        )) as SendEmailCommandOutput;
        const providerMessageId = safeProviderMessageId(output?.MessageId);
        if (!providerMessageId) {
          throw new OutboundDeliveryError({
            code: "aws_ses_invalid_response",
            reason: "Amazon SES accepted the request without a usable message ID.",
            retryable: false,
          });
        }
        return { providerMessageId };
      } catch (error) {
        throw sesError(error, now());
      }
    },
    async sendBatch(messages) {
      const replyTo = bulkCompatibility(messages);
      const results = [];
      try {
        const snapshot = input.quotaGuard ? await quotaSnapshot() : null;
        const chunkSize = snapshot
          ? Math.min(
              AWS_SES_MAX_BULK_ENTRIES,
              Math.max(
                1,
                Math.floor(safeAwsSesRecipientsPerSecond(snapshot)),
              ),
            )
          : AWS_SES_MAX_BULK_ENTRIES;
        for (let index = 0; index < messages.length; index += chunkSize) {
          const chunk = messages.slice(index, index + chunkSize);
          if (snapshot) await reserve(chunk, snapshot);
          results.push(...(await sendBulkChunk(chunk, replyTo)));
        }
        return results;
      } catch (error) {
        if (results.length > 0) {
          throw new OutboundDeliveryError({
            code: "aws_ses_partial_bulk_failure",
            reason:
              "Amazon SES accepted only part of the bulk request; PaperBoy will not replay successful entries.",
            retryable: false,
          });
        }
        throw sesError(error, now());
      }
    },
    async testConnection() {
      try {
        const [output, domains] = await Promise.all([
          getAccount(),
          verifiedDomains(),
        ]);
        return {
          accountMode:
            output?.ProductionAccessEnabled === true ? "production" : "sandbox",
          region: input.configuration.region,
          sendingEnabled: output?.SendingEnabled === true,
          verifiedDomains: domains,
        };
      } catch (error) {
        throw sesError(error, now());
      }
    },
  });
}
