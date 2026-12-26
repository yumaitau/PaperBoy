import { createHash, randomUUID } from "node:crypto";
import {
  and,
  eq,
  getTableColumns,
  gt,
  inArray,
  is,
  isNull,
  lte,
  SQL,
  sql,
} from "drizzle-orm";
import type { SQLiteTable } from "drizzle-orm/sqlite-core";
import { db } from "@/db";
import {
  apiKeys,
  broadcastRecipients,
  broadcasts,
  domains,
  emailSuppressions,
  events,
  messageAttachments,
  messages,
  orgs,
  orgMembers,
  sendRateLimitWindows,
} from "@/db/schema";
import type { ApiKeyPrincipal } from "@/lib/api-key-auth";
import {
  AuthorizationError,
  isOrgRole,
  requirePermission,
  rolesWithPermission,
} from "@/lib/authorization";
import {
  attachmentStore as configuredAttachmentStore,
  attachmentStorageKey,
  type AttachmentStore,
} from "@/lib/attachment-storage";
import {
  EmailError,
  MESSAGE_DELIVERY_MODES,
  MESSAGE_STATUSES,
  emailRequestHash,
  effectiveScheduledAt,
  matchesEmailRequestHash,
  normalizeEmailAddress,
  normalizeIdempotencyKey,
  takeIdempotencyKey,
  parseSendEmailInput,
  type MessageDeliveryMode,
  type MessageStatus,
  type SendEmailInput,
} from "@/lib/email-core";
import { authorizeSendingDomain } from "@/lib/domains";
import { isOrganizationInviteMessage } from "@/lib/organization-invite-content";
import type { providerVerifiedSenderDomains } from "@/lib/provider-sender-identities";
import { jsonValues } from "@/lib/d1-bulk";
import { OutcomeUnknownError, writtenAfterAll } from "@/lib/lost-answer";
import { messageEventStatements } from "@/lib/message-events";
import {
  requestEventWebhookJobs,
  requestMessageJob,
} from "@/lib/job-queue";
import {
  appendOpenTrackingPixel,
  createOpenTrackingUrl,
} from "@/lib/open-tracking-core";
import {
  parseTrackingSubdomain,
  rewriteHtmlLinksForMessage,
} from "@/lib/click-tracking-core";
import {
  isOutboundProvider,
  type OutboundProvider,
} from "@/lib/outbound-provider-core";
import { isPostgresErrorCode } from "@/lib/postgres-errors";
import { RateLimitConfigurationError } from "@/lib/rate-limit-core";
import { createSendRateLimitWindow } from "@/lib/rate-limits";
import { contentBytes, MAX_ROW_CONTENT_BYTES } from "@/lib/row-size";
import { materializeTemplateSendPayload } from "@/lib/templates";

export {
  loadMessageAttachments,
  type LoadedMessageAttachment,
} from "@/lib/stored-message-attachments";

export type QueuedMessageRecord = {
  createdAt: Date;
  deliveryMode: MessageDeliveryMode;
  domainId: string | null;
  environment: "live" | "test";
  id: string;
  provider: OutboundProvider;
  replayed: boolean;
  status: MessageStatus;
};

export type MessageQueuePrincipal = Omit<ApiKeyPrincipal, "apiKeyId"> & {
  apiKeyId: string | null;
};

export type BroadcastRecipientLease = {
  broadcastId: string;
  recipientId: string;
  claimedAt: Date;
};

export type QueuedMessageBatchItem =
  | {
      error: unknown;
      ok: false;
    }
  | {
      message: QueuedMessageRecord;
      ok: true;
    };

const IDEMPOTENCY_TTL_SECONDS = 24 * 60 * 60;

/** Keys created at or before this instant have expired (24 h TTL). */
function idempotencyCutoff(now = new Date()): Date {
  return new Date(now.getTime() - IDEMPOTENCY_TTL_SECONDS * 1000);
}

function activeIdempotencyWindow() {
  return gt(messages.createdAt, idempotencyCutoff());
}

function isUniqueViolation(error: unknown): boolean {
  return isPostgresErrorCode(error, "23505");
}

function messageStatus(value: string): MessageStatus {
  return MESSAGE_STATUSES.includes(value as MessageStatus)
    ? (value as MessageStatus)
    : "queued";
}

function deliveryMode(value: string): MessageDeliveryMode {
  return MESSAGE_DELIVERY_MODES.includes(value as MessageDeliveryMode)
    ? (value as MessageDeliveryMode)
    : "test-sink";
}

function outboundProvider(value: string): OutboundProvider {
  return isOutboundProvider(value) ? value : "test-sink";
}

type RecipientSuppression = {
  email: string;
  reason: "manual" | "unsubscribed" | "bounced" | "complained";
};

/**
 * Compare normalized To/CC/BCC addresses against the tenant's supplied suppression
 * rows. Throw RECIPIENT_SUPPRESSED with original field/index paths for matches;
 * unrelated rows do not block a send. The caller owns the tenant-scoped lookup.
 */
export function requireRecipientsNotSuppressed(
  recipients: { bcc: string[]; cc: string[]; to: string[] },
  suppressions: RecipientSuppression[],
): void {
  if (suppressions.length === 0) return;
  const reasons = new Map(
    suppressions.map((suppression) => [suppression.email, suppression.reason]),
  );
  /** Map a stored suppression reason to a safe field error without recipient data. */
  const reasonMessage = (reason: RecipientSuppression["reason"]) =>
    reason === "bounced"
      ? "Recipient is suppressed after a permanent bounce."
      : reason === "complained"
        ? "Recipient is suppressed after a complaint."
        : reason === "unsubscribed"
          ? "Recipient unsubscribed from organization mail."
          : "Recipient is on the organization suppression list.";
  const issues = (
    [
      ["to", recipients.to],
      ["cc", recipients.cc],
      ["bcc", recipients.bcc],
    ] as const
  ).flatMap(([field, addresses]) =>
    addresses.flatMap((recipient, index) => {
      const reason = reasons.get(normalizeEmailAddress(recipient) ?? "");
      if (!reason) return [];
      return [{ field: `${field}.${index}`, message: reasonMessage(reason) }];
    }),
  );
  if (issues.length > 0) {
    throw new EmailError("RECIPIENT_SUPPRESSED", issues);
  }
}

async function findIdempotentMessage(apiKeyId: string, key: string) {
  const [message] = await db
    .select({
      createdAt: messages.createdAt,
      deliveryMode: messages.deliveryMode,
      domainId: messages.domainId,
      environment: messages.environment,
      id: messages.id,
      provider: messages.outboundProvider,
      requestHash: messages.requestHash,
      status: messages.status,
    })
    .from(messages)
    .where(
      and(
        eq(messages.apiKeyId, apiKeyId),
        eq(messages.idempotencyKey, key),
        activeIdempotencyWindow(),
      ),
    )
    .limit(1);

  return message;
}

function replayMessage(
  message: NonNullable<Awaited<ReturnType<typeof findIdempotentMessage>>>,
  email: SendEmailInput,
): QueuedMessageRecord {
  if (
    !matchesEmailRequestHash(
      email,
      message,
      process.env.PAPERBOY_LEGACY_IDEMPOTENCY_BEFORE,
    )
  ) {
    throw new EmailError("IDEMPOTENCY_CONFLICT");
  }

  return {
    createdAt: message.createdAt,
    deliveryMode: deliveryMode(message.deliveryMode),
    domainId: message.domainId,
    environment: message.environment === "live" ? "live" : "test",
    id: message.id,
    provider: outboundProvider(message.provider),
    replayed: true,
    status: messageStatus(message.status),
  };
}

// API keys act for their creator. Removing or demoting the creator, or
// revoking/expiring the key, must stop the key from sending.
const SEND_ROLES = rolesWithPermission("messages.send");

async function requireActorCanSend(principal: MessageQueuePrincipal) {
  if (!principal.actorUserId) throw new AuthorizationError("messages.send");
  const [membership] = await db
    .select({ role: orgMembers.role })
    .from(orgMembers)
    .where(
      and(
        eq(orgMembers.orgId, principal.orgId),
        eq(orgMembers.userId, principal.actorUserId),
      ),
    )
    .limit(1);
  if (!membership || !isOrgRole(membership.role)) {
    throw new AuthorizationError("messages.send");
  }
  requirePermission(membership.role, "messages.send");
}

async function requireApiKeyCreatorCanSend(
  principal: MessageQueuePrincipal,
  now = new Date(),
) {
  if (!principal.apiKeyId) return;
  if (!principal.actorUserId) throw new AuthorizationError("messages.send");
  const [[membership], [key]] = await db.batch([
    db
      .select({ role: orgMembers.role })
      .from(orgMembers)
      .where(
        and(
          eq(orgMembers.orgId, principal.orgId),
          eq(orgMembers.userId, principal.actorUserId),
        ),
      )
      .limit(1),
    db
      .select({
        deletedAt: apiKeys.deletedAt,
        expiresAt: apiKeys.expiresAt,
        revokedAt: apiKeys.revokedAt,
      })
      .from(apiKeys)
      .where(
        and(
          eq(apiKeys.id, principal.apiKeyId),
          eq(apiKeys.orgId, principal.orgId),
        ),
      )
      .limit(1),
  ]);
  if (!membership || !isOrgRole(membership.role)) {
    throw new AuthorizationError("messages.send");
  }
  requirePermission(membership.role, "messages.send");
  if (
    !key ||
    key.revokedAt !== null ||
    key.deletedAt !== null ||
    (key.expiresAt !== null && key.expiresAt <= now)
  ) {
    throw new AuthorizationError("messages.send");
  }
}

type BatchStatement = Parameters<typeof db.batch>[0][number];

const createdSelection = {
  createdAt: messages.createdAt,
  deliveryMode: messages.deliveryMode,
  domainId: messages.domainId,
  environment: messages.environment,
  id: messages.id,
  nextAttemptAt: messages.nextAttemptAt,
  provider: messages.outboundProvider,
  status: messages.status,
};

/**
 * `INSERT INTO table (...) SELECT <values> WHERE <guard>`: a single-row insert
 * that only happens when `guard` holds at execution time. Values are encoded
 * exactly like `.values()` (JSON, epoch-ms timestamps, booleans) and omitted
 * columns take the same defaults. This is how D1 batches express "insert only
 * if the invariant still holds" without row locks.
 */
function guardedInsert<TTable extends SQLiteTable>(
  table: TTable,
  values: Partial<TTable["$inferInsert"]>,
  guard: SQL,
) {
  // Same column order and filtering drizzle uses for `.insert().select()`.
  const columns = Object.entries(getTableColumns(table)).filter(
    ([, column]) =>
      !(column as unknown as { shouldDisableInsert(): boolean }).shouldDisableInsert(),
  );
  const row = columns.map(([key, column]) => {
    const value = (values as Record<string, unknown>)[key];
    if (value !== undefined) return sql.param(value, column);
    if (column.default !== undefined && column.default !== null) {
      return is(column.default, SQL) ? column.default : sql.param(column.default, column);
    }
    if (column.defaultFn) {
      const generated = column.defaultFn();
      return is(generated, SQL) ? generated : sql.param(generated, column);
    }
    if (column.onUpdateFn) {
      const generated = column.onUpdateFn();
      return is(generated, SQL) ? generated : sql.param(generated, column);
    }
    return sql`null`;
  });
  return db.insert(table).select(sql`select ${sql.join(row, sql`, `)} where ${guard}`);
}

/** Holds while the broadcast recipient lease is still current and unlinked. */
function broadcastLeaseCurrent(
  lease: BroadcastRecipientLease,
  principal: MessageQueuePrincipal,
): SQL {
  return sql`exists (
    select 1 from ${broadcastRecipients}
    inner join ${broadcasts} on ${broadcasts.id} = ${broadcastRecipients.broadcastId}
    where ${and(
      eq(broadcastRecipients.id, lease.recipientId),
      eq(broadcasts.id, lease.broadcastId),
      eq(broadcasts.orgId, principal.orgId),
      eq(broadcasts.environment, principal.environment),
      isNull(broadcastRecipients.messageId),
      eq(broadcastRecipients.status, "processing"),
      eq(broadcastRecipients.updatedAt, lease.claimedAt),
    )}
  )`;
}

type BroadcastLeaseState =
  | { kind: "available" }
  | { kind: "linked"; message: QueuedMessageRow };

type QueuedMessageRow = {
  createdAt: Date;
  deliveryMode: string;
  domainId: string | null;
  environment: string;
  id: string;
  nextAttemptAt: Date;
  provider: string;
  status: string;
};

function broadcastLeaseQuery(
  lease: BroadcastRecipientLease,
  principal: MessageQueuePrincipal,
) {
  return db
    .select({
      messageId: broadcastRecipients.messageId,
      status: broadcastRecipients.status,
      updatedAt: broadcastRecipients.updatedAt,
    })
    .from(broadcastRecipients)
    .innerJoin(broadcasts, eq(broadcasts.id, broadcastRecipients.broadcastId))
    .where(
      and(
        eq(broadcastRecipients.id, lease.recipientId),
        eq(broadcasts.id, lease.broadcastId),
        eq(broadcasts.orgId, principal.orgId),
        eq(broadcasts.environment, principal.environment),
      ),
    )
    .limit(1);
}

/**
 * Interpret the recipient row read for this lease. A recipient already linked to
 * a message replays that message (reclaims never enqueue a second send); a stale
 * or missing lease throws.
 */
async function broadcastLeaseState(
  lease: BroadcastRecipientLease,
  recipient: Awaited<ReturnType<typeof broadcastLeaseQuery>>[number] | undefined,
): Promise<BroadcastLeaseState> {
  if (!recipient) throw new Error("Broadcast recipient is unavailable.");
  if (recipient.messageId) {
    const [existing] = await db
      .select(createdSelection)
      .from(messages)
      .where(eq(messages.id, recipient.messageId))
      .limit(1);
    if (!existing) throw new Error("Broadcast message is unavailable.");
    return { kind: "linked", message: existing };
  }
  if (
    recipient.status !== "processing" ||
    recipient.updatedAt.getTime() !== lease.claimedAt.getTime()
  ) {
    throw new Error("Broadcast recipient lease is no longer current.");
  }
  return { kind: "available" };
}

export function recipientSuppressionsQuery(orgId: string, normalized: string[]) {
  return db
    .select({
      email: emailSuppressions.email,
      reason: emailSuppressions.reason,
    })
    .from(emailSuppressions)
    .where(
      and(
        eq(emailSuppressions.orgId, orgId),
        inArray(emailSuppressions.email, jsonValues(normalized)),
      ),
    );
}

async function readRecipientSuppressions(orgId: string, normalized: string[]) {
  if (normalized.length === 0) return [];
  return recipientSuppressionsQuery(orgId, normalized);
}

/**
 * Persist a validated send in one D1 batch: clear an expired idempotency key,
 * insert the message only while the rate-limit window has room, the recipients
 * are unsuppressed and any broadcast lease is current, then count the send and
 * write events, attachments and the broadcast link, each guarded on the
 * message row existing. A reused active idempotency key aborts the batch with a
 * unique violation, which the caller resolves as a replay. When the insert's
 * guard fails, the pre-checks are repeated to raise the same error the
 * PostgreSQL version raised under its row locks.
 */
async function persistQueuedMessage(input: {
  apiKeyId: string | null;
  broadcastRecipient?: BroadcastRecipientLease;
  domain: Awaited<ReturnType<typeof authorizeSendingDomain>>;
  email: SendEmailInput;
  enforceActorSendPermission?: boolean;
  idempotencyKey: string | null;
  messageId: string;
  normalizedRecipients: string[];
  preparedAttachments: Array<{
    attachment: SendEmailInput["attachments"][number];
    attachmentId: string;
    position: number;
    storageKey: string;
  }>;
  principal: MessageQueuePrincipal;
  rateLimitNow?: Date;
  requestHash: string;
  scheduledAt: Date | null;
}): Promise<QueuedMessageRow & { eventIds: string[]; replayed: boolean }> {
  const { email, messageId, principal } = input;
  const recipients = { bcc: email.bcc, cc: email.cc, to: email.to };

  // Pre-checks run in one round trip and are evaluated in the order the
  // transactional version applied them.
  const preChecks = [
    db
      .select({
        liveRateLimitPerMinute: orgs.liveRateLimitPerMinute,
        openTrackingEnabled: orgs.openTrackingEnabled,
        testRateLimitPerMinute: orgs.testRateLimitPerMinute,
      })
      .from(orgs)
      .where(eq(orgs.id, principal.orgId))
      .limit(1),
    db
      .select({
        acceptedCount: sendRateLimitWindows.acceptedCount,
        windowStartedAt: sendRateLimitWindows.windowStartedAt,
      })
      .from(sendRateLimitWindows)
      .where(
        and(
          eq(sendRateLimitWindows.orgId, principal.orgId),
          eq(sendRateLimitWindows.environment, principal.environment),
        ),
      )
      .limit(1),
    recipientSuppressionsQuery(principal.orgId, input.normalizedRecipients),
    db
      .select({
        clickTrackingSubdomain: domains.clickTrackingSubdomain,
        enabled: domains.clickTrackingEnabled,
      })
      .from(domains)
      // Test sends and provider-verified senders have no domain row.
      .where(eq(domains.id, input.domain.domainId ?? ""))
      .limit(1),
  ] as const;
  const [orgRows, rateLimitRows, suppressions, domainRows, leaseRows] =
    input.broadcastRecipient
      ? await db.batch([
          ...preChecks,
          broadcastLeaseQuery(input.broadcastRecipient, principal),
        ])
      : [...(await db.batch(preChecks)), []];
  if (input.broadcastRecipient) {
    const lease = await broadcastLeaseState(input.broadcastRecipient, leaseRows[0]);
    if (lease.kind === "linked") {
      return { ...lease.message, eventIds: [], replayed: true };
    }
  }
  const [organization] = orgRows;
  if (!organization) {
    throw new RateLimitConfigurationError();
  }
  const window = createSendRateLimitWindow({
    environment: principal.environment,
    now: input.rateLimitNow,
    orgId: principal.orgId,
    organization,
  });
  if (window.isRowFull(rateLimitRows[0])) {
    throw window.error();
  }
  requireRecipientsNotSuppressed(recipients, suppressions);

  const [domainRow] = domainRows;
  const domainClickEnabled = domainRow?.enabled === true;
  const trackingSubdomain = domainClickEnabled
    ? parseTrackingSubdomain(domainRow?.clickTrackingSubdomain)
    : null;
  const isInvitation = isOrganizationInviteMessage(email);
  let html = email.html;
  let clickTrackingEnabled = false;
  if (!isInvitation && domainClickEnabled && html !== null) {
    const rewritten = rewriteHtmlLinksForMessage({
      baseUrl: trackingSubdomain ? `https://${trackingSubdomain}` : undefined,
      html,
      messageId,
    });
    if (rewritten.rewritten > 0) {
      html = rewritten.html;
      clickTrackingEnabled = true;
    }
  }
  let openTrackingEnabled = false;
  if (!isInvitation && organization.openTrackingEnabled && html !== null) {
    html = appendOpenTrackingPixel({
      html,
      url: createOpenTrackingUrl({ messageId }),
    });
    openTrackingEnabled = true;
  }

  // Checked here because tracking makes the HTML longer.
  const { bcc, cc, from, headers, replyTo, subject, tags, text, to } = email;
  if (
    contentBytes(html, text, subject, from, to, cc, bcc, replyTo, headers, tags) >
    MAX_ROW_CONTENT_BYTES
  ) {
    throw new EmailError("VALIDATION_ERROR", [
      {
        field: html === null ? "text" : "html",
        message: "The HTML, text, and headers of an email must not exceed 1.95 MB together.",
      },
    ]);
  }

  const createdAt = new Date();
  const messageExists = sql`exists (select 1 from ${messages} where ${messages.id} = ${messageId})`;
  const apiKeyCredentialValid = principal.apiKeyId
    ? principal.actorUserId
      ? and(
          sql`exists (select 1 from ${orgMembers}
            where ${orgMembers.orgId} = ${principal.orgId}
              and ${orgMembers.userId} = ${principal.actorUserId}
              and ${inArray(orgMembers.role, SEND_ROLES)})`,
          sql`exists (select 1 from ${apiKeys}
            where ${apiKeys.id} = ${principal.apiKeyId}
              and ${apiKeys.orgId} = ${principal.orgId}
              and ${apiKeys.revokedAt} is null
              and ${apiKeys.deletedAt} is null
              and (${apiKeys.expiresAt} is null or ${apiKeys.expiresAt} > ${createdAt.getTime()}))`,
        )
      : sql`0`
    : undefined;
  const actorSendGuard =
    input.enforceActorSendPermission && !principal.apiKeyId
      ? principal.actorUserId
        ? sql`exists (select 1 from ${orgMembers}
            where ${orgMembers.orgId} = ${principal.orgId}
              and ${orgMembers.userId} = ${principal.actorUserId}
              and ${inArray(orgMembers.role, SEND_ROLES)})`
        : sql`0`
      : undefined;
  const insertGuard = and(
    window.hasRoom,
    apiKeyCredentialValid,
    actorSendGuard,
    input.normalizedRecipients.length > 0
      ? sql`not exists (select 1 from ${emailSuppressions} where ${and(
          eq(emailSuppressions.orgId, principal.orgId),
          inArray(emailSuppressions.email, jsonValues(input.normalizedRecipients)),
        )})`
      : undefined,
    input.broadcastRecipient
      ? broadcastLeaseCurrent(input.broadcastRecipient, principal)
      : undefined,
  )!;

  const statements: BatchStatement[] = [];
  if (input.idempotencyKey && input.apiKeyId) {
    statements.push(
      db
        .update(messages)
        .set({
          idempotencyKey: null,
          requestHash: null,
          updatedAt: sql`${messages.updatedAt}`,
        })
        .where(
          and(
            eq(messages.apiKeyId, input.apiKeyId),
            eq(messages.idempotencyKey, input.idempotencyKey),
            lte(messages.createdAt, idempotencyCutoff(createdAt)),
            apiKeyCredentialValid,
          ),
        ),
    );
  }
  const queuedEvent = messageEventStatements({
    createdAt,
    data: {},
    messageId,
    type: "queued",
  });
  const eventIds = [queuedEvent.eventId];
  const messageStatementIndex = statements.length;
  statements.push(
    guardedInsert(
      messages,
      {
        apiKeyId: input.apiKeyId,
        bcc: email.bcc,
        cc: email.cc,
        clickTrackingEnabled,
        createdAt,
        deliveryMode: input.domain.mode,
        domainId: input.domain.domainId,
        environment: principal.environment,
        from: email.from,
        headers: email.headers,
        html,
        id: messageId,
        idempotencyKey: input.idempotencyKey,
        nextAttemptAt: input.scheduledAt ?? createdAt,
        openTrackingEnabled,
        orgId: principal.orgId,
        outboundProvider: input.domain.provider,
        replyTo: email.replyTo,
        requestHash: input.idempotencyKey ? input.requestHash : null,
        scheduledAt: input.scheduledAt,
        subject: email.subject,
        tags: email.tags,
        textBody: email.text,
        to: email.to,
        updatedAt: createdAt,
      },
      insertGuard,
    ).returning(createdSelection),
    window.consume(messageExists),
    ...queuedEvent.statements,
  );
  if (input.scheduledAt) {
    const scheduled = messageEventStatements({
      createdAt,
      data: { scheduled_at: input.scheduledAt.toISOString() },
      messageId,
      type: "scheduled",
    });
    eventIds.push(scheduled.eventId);
    statements.push(
      ...scheduled.statements,
      // Both events share createdAt; order "scheduled" after "queued" the way
      // the serial sequence did.
      db
        .update(events)
        .set({
          sequence: sql`(select max(${events.sequence}) + 1 from ${events} where ${events.messageId} = ${messageId})`,
        })
        .where(eq(events.id, scheduled.eventId)),
    );
  }
  for (const { attachment, attachmentId, position, storageKey } of input.preparedAttachments) {
    statements.push(
      guardedInsert(
        messageAttachments,
        {
          byteSize: attachment.size,
          contentId: attachment.contentId,
          contentSha256: attachment.contentSha256,
          contentType: attachment.contentType,
          filename: attachment.filename,
          id: attachmentId,
          messageId,
          position,
          storageKey,
        },
        messageExists,
      ),
    );
  }
  if (input.broadcastRecipient) {
    statements.push(
      db
        .update(broadcastRecipients)
        .set({
          failureCode: null,
          messageId,
          // Commit completion too, so even deleting the message later cannot
          // turn an interrupted acknowledgement into another send.
          status: "queued",
          processedAt: createdAt,
          updatedAt: createdAt,
        })
        .where(
          and(
            eq(broadcastRecipients.id, input.broadcastRecipient.recipientId),
            messageExists,
          ),
        ),
    );
  }

  const [inserted] = await db.batch(statements as [BatchStatement, ...BatchStatement[]]).then(
    (results) => results[messageStatementIndex] as QueuedMessageRow[],
    async (error: unknown) => [
      await writtenAfterAll(error, () =>
        db.select(createdSelection).from(messages).where(eq(messages.id, messageId)),
      ),
    ],
  );
  if (inserted) return { ...inserted, eventIds, replayed: false };

  // The guarded insert skipped: a concurrent writer changed state between the
  // pre-checks and the batch. Re-run them to raise the matching error.
  if (input.broadcastRecipient) {
    const [recipient] = await broadcastLeaseQuery(input.broadcastRecipient, principal);
    const lease = await broadcastLeaseState(input.broadcastRecipient, recipient);
    if (lease.kind === "linked") {
      return { ...lease.message, eventIds: [], replayed: true };
    }
  }
  await requireApiKeyCreatorCanSend(principal, createdAt);
  if (input.enforceActorSendPermission && !principal.apiKeyId) {
    await requireActorCanSend(principal);
  }
  await window.precheck();
  requireRecipientsNotSuppressed(
    recipients,
    await readRecipientSuppressions(principal.orgId, input.normalizedRecipients),
  );
  throw window.error();
}

/**
 * Materialize templates and validate a send, then persist its normalized fields,
 * provider snapshot, attachment metadata, and initial events in one D1 batch.
 * Reauthorize API-key creators; trusted callers without an API key must authorize
 * their own entry point. Domain/provider readiness, rate limits, and suppressions
 * are enforced before a new message is committed. Active idempotency keys replay
 * matching requests or raise a conflict. Notify the job queue only after commit.
 * On failure, attempt to delete newly stored blobs; a concurrent idempotency-key
 * conflict may resolve to a replay, otherwise the error propagates.
 */
export async function queueEmail(input: {
  allowAttachments?: boolean;
  attachmentStore?: AttachmentStore;
  /** Internal broadcast lease, never accepted from an email API payload. */
  broadcastRecipient?: BroadcastRecipientLease;
  /** Enforce atomic actor `messages.send` role checks on console/test sends without an API key. */
  enforceActorSendPermission?: boolean;
  idempotencyKey?: unknown;
  payload: unknown;
  principal: MessageQueuePrincipal;
  providerEnvironment?: Readonly<Record<string, string | undefined>>;
  providerSenderDomains?: typeof providerVerifiedSenderDomains;
  rateLimitNow?: Date;
}): Promise<QueuedMessageRecord> {
  if (input.rateLimitNow && !Number.isFinite(input.rateLimitNow.getTime())) {
    throw new RangeError("Rate limit timestamp must be a valid date.");
  }
  // Claiming a broadcast recipient just checked its sender, and the insert guard
  // checks again, so a separate read per recipient would only add latency.
  if (!input.broadcastRecipient) {
    await requireApiKeyCreatorCanSend(input.principal);
  }
  if (input.enforceActorSendPermission && !input.principal.apiKeyId) {
    await requireActorCanSend(input.principal);
  }
  return queueAuthorizedEmail(input);
}

async function queueAuthorizedEmail(input: {
  allowAttachments?: boolean;
  attachmentStore?: AttachmentStore;
  broadcastRecipient?: BroadcastRecipientLease;
  enforceActorSendPermission?: boolean;
  idempotencyKey?: unknown;
  payload: unknown;
  principal: MessageQueuePrincipal;
  providerEnvironment?: Readonly<Record<string, string | undefined>>;
  providerSenderDomains?: typeof providerVerifiedSenderDomains;
  rateLimitNow?: Date;
}): Promise<QueuedMessageRecord> {
  const payload = await materializeTemplateSendPayload({
    orgId: input.principal.orgId,
    payload: input.payload,
  });
  const email = parseSendEmailInput(payload, {
    allowAttachments: input.allowAttachments,
  });
  const idempotencyKey = normalizeIdempotencyKey(input.idempotencyKey);
  const apiKeyId = input.principal.apiKeyId;
  if (idempotencyKey && !apiKeyId) {
    throw new Error("Idempotency keys require an API-key queue principal.");
  }
  const requestHash = emailRequestHash(email);
  const scheduledAt = effectiveScheduledAt(email.scheduledAt);
  const normalizedRecipients = [
    ...new Set(
      [...email.to, ...email.cc, ...email.bcc].flatMap(
        (recipient) => normalizeEmailAddress(recipient) ?? [],
      ),
    ),
  ];

  if (idempotencyKey && apiKeyId) {
    const existing = await findIdempotentMessage(
      apiKeyId,
      idempotencyKey,
    );

    if (existing) {
      const replay = replayMessage(existing, email);
      const suppressions = await readRecipientSuppressions(
        input.principal.orgId,
        normalizedRecipients,
      );
      requireRecipientsNotSuppressed(
        { bcc: email.bcc, cc: email.cc, to: email.to },
        suppressions,
      );
      return replay;
    }
  }

  const domain = await authorizeSendingDomain(
    {
      environment: input.principal.environment,
      fromDomain: email.fromDomain,
      orgId: input.principal.orgId,
      providerEnvironment: input.providerEnvironment,
    },
    { providerSenderDomains: input.providerSenderDomains },
  );
  if (domain.provider === "aws-ses" && email.to.length !== 1) {
    throw new EmailError("VALIDATION_ERROR", [
      {
        field: "to",
        message:
          "Amazon SES messages require exactly one recipient; use a batch or broadcast for bulk delivery.",
      },
    ]);
  }

  const attachmentStore = input.attachmentStore ?? configuredAttachmentStore;
  const messageId = randomUUID();
  const storedKeys: string[] = [];

  try {
    const uploadResults = await Promise.allSettled(
      email.attachments.map(async (attachment, position) => {
        const attachmentId = randomUUID();
        const storageKey = attachmentStorageKey({
          attachmentId,
          messageId,
          orgId: input.principal.orgId,
        });

        // First, as an upload that fails can have been stored all the same.
        storedKeys.push(storageKey);
        await attachmentStore.put({
          content: attachment.content,
          storageKey,
        });
        return {
          attachment,
          attachmentId,
          position,
          storageKey,
        };
      }),
    );
    const failedUpload = uploadResults.find(
      (result): result is PromiseRejectedResult => result.status === "rejected",
    );
    if (failedUpload) {
      throw failedUpload.reason;
    }
    const preparedAttachments = uploadResults.map(
      (result) =>
        (
          result as PromiseFulfilledResult<{
            attachment: (typeof email.attachments)[number];
            attachmentId: string;
            position: number;
            storageKey: string;
          }>
        ).value,
    );

    const created = await persistQueuedMessage({
      apiKeyId,
      broadcastRecipient: input.broadcastRecipient,
      domain,
      email,
      enforceActorSendPermission: input.enforceActorSendPermission,
      idempotencyKey,
      messageId,
      normalizedRecipients,
      preparedAttachments,
      principal: input.principal,
      rateLimitNow: input.rateLimitNow,
      requestHash,
      scheduledAt,
    });

    if (created.replayed && storedKeys.length > 0) {
      await Promise.allSettled(
        storedKeys.map((storageKey) => attachmentStore.delete(storageKey)),
      );
    }

    if (!created.replayed) {
      requestMessageJob({
        attemptCount: 0,
        messageId: created.id,
        runAt: created.nextAttemptAt,
      });
      requestEventWebhookJobs(created.eventIds);
    }

    return {
      createdAt: created.createdAt,
      deliveryMode: deliveryMode(created.deliveryMode),
      domainId: created.domainId,
      environment: created.environment === "live" ? "live" : "test",
      id: created.id,
      provider: outboundProvider(created.provider),
      replayed: created.replayed,
      status: messageStatus(created.status),
    };
  } catch (error) {
    // An email that may have been stored keeps its attachments.
    if (error instanceof OutcomeUnknownError) throw error;
    await Promise.allSettled(
      storedKeys.map((storageKey) => attachmentStore.delete(storageKey)),
    );

    if (idempotencyKey && apiKeyId && isUniqueViolation(error)) {
      const existing = await findIdempotentMessage(
        apiKeyId,
        idempotencyKey,
      );

      if (existing) {
        const replay = replayMessage(existing, email);
        const suppressions = await readRecipientSuppressions(
          input.principal.orgId,
          normalizedRecipients,
        );
        requireRecipientsNotSuppressed(
          { bcc: email.bcc, cc: email.cc, to: email.to },
          suppressions,
        );
        return replay;
      }
    }

    throw error;
  }
}

/**
 * Queue up to 100 emails, each accepted or refused by itself. With an idempotency
 * key, sending the same list again returns what was accepted the first time and
 * queues only what was not: every place in the list has a key of its own, unless
 * the email there carries one.
 */
export async function queueEmailBatch(input: {
  idempotencyKey?: unknown;
  payloads: unknown[];
  principal: MessageQueuePrincipal;
  providerEnvironment?: Readonly<Record<string, string | undefined>>;
  rateLimitNow?: Date;
}): Promise<QueuedMessageBatchItem[]> {
  const batchKey = normalizeIdempotencyKey(input.idempotencyKey);
  const batchHash = batchKey && createHash("sha256").update(batchKey).digest("hex");
  await requireApiKeyCreatorCanSend(input.principal);
  return Promise.all(
    input.payloads.map(async (item, index) => {
      try {
        const { idempotencyKey, payload } = takeIdempotencyKey(item);
        return {
          message: await queueAuthorizedEmail({
            allowAttachments: false,
            idempotencyKey: idempotencyKey ?? (batchHash && `batch:${batchHash}:${index}`),
            payload,
            principal: input.principal,
            providerEnvironment: input.providerEnvironment,
            rateLimitNow: input.rateLimitNow,
          }),
          ok: true as const,
        };
      } catch (error) {
        return { error, ok: false as const };
      }
    }),
  );
}
