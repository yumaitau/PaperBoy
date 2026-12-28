import { createHash } from "node:crypto";
import { contentTypeForFilename } from "@/lib/attachment-content-type";
import { normalizeSendingDomain } from "@/lib/domain-core";

export const MESSAGE_STATUSES = [
  "queued",
  "sending",
  "sent",
  "failed",
  "cancelled",
] as const;
export type MessageStatus = (typeof MESSAGE_STATUSES)[number];

export const MESSAGE_DELIVERY_MODES = ["live", "test-sink"] as const;
export type MessageDeliveryMode = (typeof MESSAGE_DELIVERY_MODES)[number];

export type EmailTag = {
  name: string;
  value: string;
};

export type EmailAttachment = {
  content: Buffer;
  contentId: string | null;
  contentSha256: string;
  contentType: string;
  filename: string;
  size: number;
};

export type SendEmailInput = {
  attachments: EmailAttachment[];
  bcc: string[];
  cc: string[];
  from: string;
  fromAddress: string;
  fromDomain: string;
  headers: Record<string, string>;
  html: string | null;
  replyTo: string[];
  scheduledAt: Date | null;
  subject: string;
  tags: EmailTag[];
  text: string | null;
  to: string[];
};

export type EmailValidationIssue = {
  field: string;
  message: string;
};

export type EmailErrorCode =
  | "ATTACHMENTS_TOO_LARGE"
  | "IDEMPOTENCY_CONFLICT"
  | "RECIPIENT_SUPPRESSED"
  | "VALIDATION_ERROR";

export class EmailError extends Error {
  constructor(
    readonly code: EmailErrorCode,
    readonly issues: EmailValidationIssue[] = [],
  ) {
    super(code);
    this.name = "EmailError";
  }
}

const MAX_ADDRESS_LENGTH = 254;
export const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;
export const MAX_ATTACHMENTS = 100;
const MAX_BODY_LENGTH = 2 * 1024 * 1024;
export const MAX_RECIPIENTS = 50;
const MAX_SUBJECT_LENGTH = 998;
const MAX_TAGS = 75;
const MAX_TAG_LENGTH = 256;
export const MAX_HEADERS = 50;
export const MAX_HEADER_NAME_LENGTH = 128;
export const MAX_HEADER_VALUE_LENGTH = 998;
export const MAX_CONTENT_ID_LENGTH = 256;
const SEND_FIELDS = new Set([
  "attachments",
  "bcc",
  "cc",
  "from",
  "headers",
  "scheduled_at",
  "to",
  "reply_to",
  "subject",
  "html",
  "text",
  "tags",
]);
const LOCAL_PART_PATTERN = /^[A-Z0-9.!#$%&'*+/=?^_`{|}~-]+$/i;
const TAG_PATTERN = /^[A-Z0-9_-]+$/i;
// RFC 5322 section 3.6.8 ftext, which permits parentheses unlike HTTP token.
export const HEADER_NAME_PATTERN = /^[\x21-\x39\x3b-\x7e]+$/;
// The pair alternative preserves supplementary characters even when the pattern
// is used without /u (as in JSON Schema). A lone UTF-16 half has no UTF-8 identity.
export const CONTENT_ID_PATTERN = /^(?:[^\s<>,;\x00-\x1f\x7f\uD800-\uDFFF]|[\uD800-\uDBFF][\uDC00-\uDFFF])+$/;
export const RESERVED_HEADER_NAMES: ReadonlySet<string> = new Set([
  "bcc",
  "cc",
  "content-transfer-encoding",
  "content-type",
  "date",
  "dkim-signature",
  "domainkey-signature",
  "from",
  "message-id",
  "mime-version",
  "received",
  "reply-to",
  "return-path",
  "return-receipt-to",
  "sender",
  "subject",
  "to",
  "x-paperboy-message-id",
]);
const CONTENT_TYPE_PATTERN =
  /^[A-Z0-9!#$&^_.+-]+\/[A-Z0-9!#$&^_.+-]+$/i;
const MAX_ATTACHMENT_BASE64_LENGTH =
  Math.ceil(MAX_ATTACHMENT_BYTES / 3) * 4;

function isRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function parseAddress(value: unknown) {
  if (typeof value !== "string" || /[\u0000-\u001f\u007f]/.test(value)) {
    return null;
  }

  const input = value.trim();

  if (!input || input.length > 320) {
    return null;
  }

  const friendly = /^(.*?)\s*<([^<>]+)>$/.exec(input);
  const displayName = friendly?.[1].trim() ?? "";
  const address = (friendly?.[2] ?? input).trim();

  if (
    (!friendly && /[<>]/.test(address)) ||
    /[<>\r\n]/.test(displayName) ||
    (/[,;@]/.test(displayName) && !/^"(?:[^"\\]|\\.)*"$/.test(displayName)) ||
    address.length > MAX_ADDRESS_LENGTH
  ) {
    return null;
  }

  const at = address.lastIndexOf("@");

  if (at <= 0 || at !== address.indexOf("@")) {
    return null;
  }

  const localPart = address.slice(0, at);
  const domain = normalizeSendingDomain(address.slice(at + 1));

  if (
    !domain ||
    localPart.length > 64 ||
    localPart.startsWith(".") ||
    localPart.endsWith(".") ||
    localPart.includes("..") ||
    !LOCAL_PART_PATTERN.test(localPart)
  ) {
    return null;
  }

  const normalizedAddress = `${localPart}@${domain}`;

  return {
    address: normalizedAddress,
    domain,
    formatted: displayName
      ? `${displayName} <${normalizedAddress}>`
      : normalizedAddress,
  };
}

export function normalizeEmailAddress(value: unknown): string | null {
  return parseAddress(value)?.address.toLowerCase() ?? null;
}

export function parseEmailAddressField(value: unknown) {
  return parseAddress(value);
}

/**
 * Split `Name <address>` into its parts, with any quoting around the name
 * removed. Mail libraries and providers read the combined form differently:
 * some drop "(Support)" from the name as a comment, others reject accents.
 */
export function parseMailbox(
  value: string,
): { address: string; name: string | null } | null {
  const parsed = parseAddress(value);
  if (!parsed) return null;
  const displayName = parsed.formatted.slice(0, -(parsed.address.length + 2)).trim();
  const quoted = /^"((?:[^"\\]|\\.)*)"$/.exec(displayName);
  const name = (quoted ? quoted[1].replace(/\\(.)/g, "$1") : displayName).trim();
  return { address: parsed.address, name: name || null };
}

/**
 * The bare address of a stored `Name <address>`. Received mail may come from an
 * address that the rules for sending refuse, so this never fails.
 */
export function mailboxAddress(value: string): string {
  return parseAddress(value)?.address ?? /<([^<>]+)>$/.exec(value)?.[1] ?? value;
}

function parseAddressList(
  value: unknown,
  field: string,
  issues: EmailValidationIssue[],
): string[] {
  if (value === undefined) {
    return [];
  }

  const values = typeof value === "string" ? [value] : Array.isArray(value) ? value : null;

  if (!values) {
    issues.push({ field, message: "Enter one address or an array of addresses." });
    return [];
  }

  if (values.length > MAX_RECIPIENTS) {
    issues.push({ field, message: "Provide at most 50 addresses." });
    return [];
  }

  return values.flatMap((candidate, index) => {
    const parsed = parseAddress(candidate);

    if (!parsed) {
      issues.push({
        field: `${field}.${index}`,
        message: "Enter a valid email address.",
      });
      return [];
    }

    return [parsed.formatted];
  });
}

function bodyValue(
  value: unknown,
  field: "html" | "text",
  issues: EmailValidationIssue[],
): string | null {
  if (value === undefined) {
    return null;
  }

  if (typeof value !== "string") {
    issues.push({ field, message: "Must be a string." });
    return null;
  }

  if (value.length > MAX_BODY_LENGTH) {
    issues.push({ field, message: "Must not exceed 2 MiB." });
  }

  return value;
}

function parseTags(
  value: unknown,
  issues: EmailValidationIssue[],
): EmailTag[] {
  if (value === undefined) {
    return [];
  }

  if (!Array.isArray(value)) {
    issues.push({ field: "tags", message: "Must be an array." });
    return [];
  }

  if (value.length > MAX_TAGS) {
    issues.push({ field: "tags", message: "Must contain at most 75 tags." });
  }

  const tags: EmailTag[] = [];

  value.slice(0, MAX_TAGS).forEach((candidate, index) => {
    if (
      !isRecord(candidate) ||
      Object.keys(candidate).some((key) => key !== "name" && key !== "value")
    ) {
      issues.push({
        field: `tags.${index}`,
        message: "Must contain only name and value.",
      });
      return;
    }

    const { name, value: tagValue } = candidate;

    if (
      typeof name !== "string" ||
      name.length === 0 ||
      name.length > MAX_TAG_LENGTH ||
      !TAG_PATTERN.test(name)
    ) {
      issues.push({
        field: `tags.${index}.name`,
        message:
          "Use 1-256 ASCII letters, numbers, underscores, or dashes.",
      });
    }

    if (
      typeof tagValue !== "string" ||
      tagValue.length === 0 ||
      tagValue.length > MAX_TAG_LENGTH ||
      !TAG_PATTERN.test(tagValue)
    ) {
      issues.push({
        field: `tags.${index}.value`,
        message:
          "Use 1-256 ASCII letters, numbers, underscores, or dashes.",
      });
    }

    if (typeof name === "string" && typeof tagValue === "string") {
      tags.push({ name, value: tagValue });
    }
  });

  return tags;
}

const MAX_SCHEDULE_AHEAD_MS = 365 * 24 * 60 * 60 * 1000;
const SCHEDULE_GRACE_MS = 60 * 1000;

function parseScheduledAt(
  value: unknown,
  now: Date,
  issues: EmailValidationIssue[],
): Date | null {
  if (!Number.isFinite(now.getTime())) {
    throw new RangeError("Validation clock must be a valid date.");
  }
  if (value === undefined || value === null || value === "") {
    return null;
  }

  if (typeof value !== "string" || /[\u0000-\u001f\u007f]/.test(value)) {
    issues.push({
      field: "scheduled_at",
      message: "Use an ISO 8601 UTC instant such as 2026-09-06T01:30:00Z.",
    });
    return null;
  }

  const trimmed = value.trim();
  const match =
    /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,9})?)?(Z|[+-](\d{2}):?(\d{2}))$/.exec(
      trimmed,
    );
  const parsed = new Date(trimmed);

  const validCalendarDate = (() => {
    if (!match || Number.isNaN(parsed.getTime())) return false;
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    const hour = Number(match[4]);
    const minute = Number(match[5]);
    const second = match[6] === undefined ? 0 : Number(match[6]);
    const offsetHour = match[8] === undefined ? 0 : Number(match[8]);
    const offsetMinute = match[9] === undefined ? 0 : Number(match[9]);
    if (
      month < 1 ||
      month > 12 ||
      day < 1 ||
      day > 31 ||
      hour > 23 ||
      minute > 59 ||
      second > 59 ||
      offsetHour > 23 ||
      offsetMinute > 59
    ) {
      return false;
    }
    const calendar = new Date(Date.UTC(year, month - 1, day));
    return (
      calendar.getUTCFullYear() === year &&
      calendar.getUTCMonth() === month - 1 &&
      calendar.getUTCDate() === day
    );
  })();

  if (!validCalendarDate) {
    issues.push({
      field: "scheduled_at",
      message: "Use an ISO 8601 UTC instant such as 2026-09-06T01:30:00Z.",
    });
    return null;
  }

  if (parsed.getTime() - now.getTime() > MAX_SCHEDULE_AHEAD_MS) {
    issues.push({
      field: "scheduled_at",
      message: "Schedule at most 365 days ahead.",
    });
    return null;
  }

  return parsed;
}

// Keep the requested instant stable for idempotency; only delivery timing uses
// the grace window. A retry must not change the identity of the request.
export function effectiveScheduledAt(
  scheduledAt: Date | null,
  now = new Date(),
): Date | null {
  if (!Number.isFinite(now.getTime())) {
    throw new RangeError("Validation clock must be a valid date.");
  }
  return scheduledAt && scheduledAt.getTime() > now.getTime() + SCHEDULE_GRACE_MS
    ? scheduledAt
    : null;
}

export function parseRescheduledAt(value: unknown, now = new Date()): Date | null {
  if (!isRecord(value)) {
    throw new EmailError("VALIDATION_ERROR", [
      { field: "body", message: "Must be a JSON object." },
    ]);
  }

  const issues: EmailValidationIssue[] = [];

  for (const field of Object.keys(value)) {
    if (field !== "scheduled_at") {
      issues.push({ field, message: "This field is not supported." });
      if (issues.length >= 100) break;
    }
  }

  if (!Object.hasOwn(value, "scheduled_at")) {
    issues.push({
      field: "scheduled_at",
      message: "Use an ISO 8601 UTC instant such as 2026-09-06T01:30:00Z.",
    });
  }

  const scheduledAt =
    issues.length > 0
      ? null
      : parseScheduledAt(value.scheduled_at, now, issues);

  if (issues.length > 0) {
    throw new EmailError("VALIDATION_ERROR", issues.slice(0, 100));
  }

  return effectiveScheduledAt(scheduledAt, now);
}

/**
 * Collect allowed custom headers without changing name casing or values.
 * Missing input yields an empty map; invalid names, reserved delivery headers,
 * excess entries, and invalid values append issues. Callers must reject the
 * entire request if issues remain rather than send this partial result.
 */
function parseHeaders(
  value: unknown,
  issues: EmailValidationIssue[],
): Record<string, string> {
  if (value === undefined) {
    return {};
  }

  if (!isRecord(value)) {
    issues.push({ field: "headers", message: "Must be an object." });
    return {};
  }

  const entries = Object.entries(value);

  if (entries.length > MAX_HEADERS) {
    issues.push({
      field: "headers",
      message: `Must contain at most ${MAX_HEADERS} headers.`,
    });
  }

  const headers: Record<string, string> = {};

  entries.slice(0, MAX_HEADERS).forEach(([name, headerValue]) => {
    if (
      name.length === 0 ||
      name.length > MAX_HEADER_NAME_LENGTH ||
      !HEADER_NAME_PATTERN.test(name) ||
      RESERVED_HEADER_NAMES.has(name.toLowerCase()) ||
      name.toLowerCase().startsWith("x-paperboy-")
    ) {
      issues.push({
        field: `headers.${name}`,
        message: "Use a custom header name; delivery headers are reserved.",
      });
      return;
    }

    if (
      typeof headerValue !== "string" ||
      headerValue.length === 0 ||
      // Match JSON Schema maxLength: supplementary characters count once.
      [...headerValue].length > MAX_HEADER_VALUE_LENGTH ||
      /[\u0000-\u0008\u000a-\u001f\u007f]/.test(headerValue)
    ) {
      issues.push({
        field: `headers.${name}`,
        message: "Use a single-line value of at most 998 characters.",
      });
      return;
    }

    headers[name] = headerValue;
  });

  return headers;
}

/**
 * Decode canonical Base64 and derive byte sizes, SHA-256 digests, lowercase MIME
 * types, and nullable CIDs. Validate filenames, content IDs, and bounded counts
 * by appending issues; the returned list is usable only if the caller finds none.
 * Throw ATTACHMENTS_TOO_LARGE immediately for encoded or aggregate byte limits.
 */
function parseAttachments(
  value: unknown,
  issues: EmailValidationIssue[],
): EmailAttachment[] {
  if (value === undefined) {
    return [];
  }

  if (!Array.isArray(value)) {
    issues.push({ field: "attachments", message: "Must be an array." });
    return [];
  }

  if (value.length > MAX_ATTACHMENTS) {
    issues.push({
      field: "attachments",
      message: `Must contain at most ${MAX_ATTACHMENTS} files.`,
    });
  }

  const attachments: EmailAttachment[] = [];
  let totalBytes = 0;

  value.slice(0, MAX_ATTACHMENTS).forEach((candidate, index) => {
    if (
      !isRecord(candidate) ||
      Object.keys(candidate).some(
        (key) =>
          key !== "content" &&
          key !== "content_id" &&
          key !== "content_type" &&
          key !== "filename",
      )
    ) {
      issues.push({
        field: `attachments.${index}`,
        message:
          "Must contain only content, content_id, content_type, and filename.",
      });
      return;
    }

    const content = candidate.content;
    const contentId = candidate.content_id;
    const filename = candidate.filename;
    // Optional, as in Resend: derived from the filename when absent.
    const contentType =
      candidate.content_type ??
      contentTypeForFilename(typeof filename === "string" ? filename : "");
    let decoded: Buffer | null = null;

    if (typeof content !== "string" || content.length === 0) {
      issues.push({
        field: `attachments.${index}.content`,
        message: "Provide canonical Base64 file content.",
      });
    } else if (content.length > MAX_ATTACHMENT_BASE64_LENGTH) {
      throw new EmailError("ATTACHMENTS_TOO_LARGE");
    } else if (content.length % 4 !== 0) {
      issues.push({
        field: `attachments.${index}.content`,
        message: "Provide canonical Base64 file content.",
      });
    } else {
      // Only the end can hold "=" or stray bits, so nothing large is encoded again.
      const end = content.slice(-4);
      const canonical =
        !/[^A-Za-z0-9+/]/.test(content.slice(0, -4)) &&
        Buffer.from(end, "base64").toString("base64") === end;
      decoded = canonical ? Buffer.from(content, "base64") : null;

      if (!decoded) {
        issues.push({
          field: `attachments.${index}.content`,
          message: "Provide canonical Base64 file content.",
        });
      } else {
        totalBytes += decoded.length;
        if (totalBytes > MAX_ATTACHMENT_BYTES) {
          throw new EmailError("ATTACHMENTS_TOO_LARGE");
        }
      }
    }

    if (
      typeof filename !== "string" ||
      filename.length === 0 ||
      filename !== filename.trim() ||
      Buffer.byteLength(filename, "utf8") > 255 ||
      /[\\/\u0000-\u001f\u007f]/.test(filename) ||
      filename === "." ||
      filename === ".."
    ) {
      issues.push({
        field: `attachments.${index}.filename`,
        message:
          "Use a filename of at most 255 bytes without paths or control characters.",
      });
    }

    if (
      typeof contentType !== "string" ||
      contentType.length > 127 ||
      !CONTENT_TYPE_PATTERN.test(contentType)
    ) {
      issues.push({
        field: `attachments.${index}.content_type`,
        message: "Use a MIME type such as application/pdf or image/png.",
      });
    }

    let normalizedContentId: string | null = null;

    if (contentId === undefined || contentId === null || contentId === "") {
      normalizedContentId = null;
    } else if (
      typeof contentId !== "string" ||
      [...contentId].length > MAX_CONTENT_ID_LENGTH ||
      !CONTENT_ID_PATTERN.test(contentId)
    ) {
      issues.push({
        field: `attachments.${index}.content_id`,
        message:
          "Use a well-formed Unicode CID reference without ASCII control characters, spaces, angle brackets, commas, or semicolons.",
      });
    } else {
      normalizedContentId = contentId;
    }

    if (
      decoded &&
      typeof filename === "string" &&
      typeof contentType === "string"
    ) {
      attachments.push({
        content: decoded,
        contentId: normalizedContentId,
        contentSha256: createHash("sha256").update(decoded).digest("hex"),
        contentType: contentType.toLowerCase(),
        filename,
        size: decoded.length,
      });
    }
  });

  return attachments;
}

/**
 * Validate a Resend-shaped payload and return normalized send fields, decoded
 * attachments, and the requested schedule instant. Require a sender, subject,
 * nonempty body, and at most 50 recipients across To/CC/BCC; reply-to is separate.
 * Batch callers can forbid attachments, and tests can supply the validation clock.
 * Throw EmailError with field issues or ATTACHMENTS_TOO_LARGE; no I/O occurs.
 */
export function parseSendEmailInput(
  value: unknown,
  options: { allowAttachments?: boolean; now?: Date } = {},
): SendEmailInput {
  if (!isRecord(value)) {
    throw new EmailError("VALIDATION_ERROR", [
      { field: "body", message: "Must be a JSON object." },
    ]);
  }

  const issues: EmailValidationIssue[] = [];

  for (const field of Object.keys(value)) {
    if (!SEND_FIELDS.has(field)) {
      issues.push({ field, message: "This field is not supported." });
      if (issues.length >= 100) break;
    }
  }

  if (value.attachments !== undefined && options.allowAttachments === false) {
    issues.push({
      field: "attachments",
      message: "Attachments are not supported by the batch endpoint.",
    });
  }

  const attachments =
    options.allowAttachments === false
      ? []
      : parseAttachments(value.attachments, issues);

  const parsedFrom = parseAddress(value.from);

  if (!parsedFrom) {
    issues.push({
      field: "from",
      message: "Enter a sender such as Name <sender@example.com>.",
    });
  }

  const recipientValues =
    typeof value.to === "string"
      ? [value.to]
      : Array.isArray(value.to)
        ? value.to
        : [];

  if (recipientValues.length === 0) {
    issues.push({
      field: "to",
      message: "Provide at least one recipient address.",
    });
  } else if (recipientValues.length > MAX_RECIPIENTS) {
    issues.push({ field: "to", message: "Provide at most 50 recipients." });
  }

  const recipients = recipientValues.slice(0, MAX_RECIPIENTS).flatMap((recipient, index) => {
    const parsed = parseAddress(recipient);

    if (!parsed) {
      issues.push({
        field: `to.${index}`,
        message: "Enter a valid recipient address.",
      });
      return [];
    }

    return [parsed.formatted];
  });

  const subject = value.subject;

  if (
    typeof subject !== "string" ||
    subject.trim().length === 0 ||
    subject.length > MAX_SUBJECT_LENGTH ||
    /[\u0000-\u001f\u007f]/.test(subject)
  ) {
    issues.push({
      field: "subject",
      message: "Enter a single-line subject of at most 998 characters.",
    });
  }

  const html = bodyValue(value.html, "html", issues);
  const text = bodyValue(value.text, "text", issues);

  if (!(html && html.length > 0) && !(text && text.length > 0)) {
    issues.push({
      field: "body",
      message: "Provide non-empty html or text content.",
    });
  }

  const tags = parseTags(value.tags, issues);
  const replyTo = parseAddressList(value.reply_to, "reply_to", issues);
  const cc = parseAddressList(value.cc, "cc", issues);
  const bcc = parseAddressList(value.bcc, "bcc", issues);
  const headers = parseHeaders(value.headers, issues);
  const scheduledAt = parseScheduledAt(
    value.scheduled_at,
    options.now ?? new Date(),
    issues,
  );

  if (recipients.length + cc.length + bcc.length > MAX_RECIPIENTS) {
    issues.push({
      field: "to",
      message: "Provide at most 50 recipients across to, cc, and bcc.",
    });
  }

  if (issues.length > 0 || !parsedFrom || typeof subject !== "string") {
    throw new EmailError("VALIDATION_ERROR", issues.slice(0, 100));
  }

  return {
    attachments,
    bcc,
    cc,
    from: parsedFrom.formatted,
    fromAddress: parsedFrom.address,
    fromDomain: parsedFrom.domain,
    headers,
    html,
    replyTo,
    scheduledAt,
    subject,
    tags,
    text,
    to: recipients,
  };
}

export function normalizeIdempotencyKey(
  value: unknown,
  field = "Idempotency-Key",
): string | null {
  if (value === null || value === undefined) {
    return null;
  }

  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > 256 ||
    !/^[\x21-\x7e]+$/.test(value)
  ) {
    throw new EmailError("VALIDATION_ERROR", [
      {
        field,
        message: "Use 1-256 visible ASCII characters without spaces.",
      },
    ]);
  }

  return value;
}

/** Separate the `idempotency_key` that a send may carry in JSON from the email. */
export function takeIdempotencyKey(payload: unknown): {
  idempotencyKey: string | null;
  payload: unknown;
} {
  if (!isRecord(payload) || !Object.hasOwn(payload, "idempotency_key")) {
    return { idempotencyKey: null, payload };
  }
  const { idempotency_key: raw, ...email } = payload;
  // Null here is a mistake in the caller's code, not a wish to go without.
  const idempotencyKey = normalizeIdempotencyKey(raw ?? "", "idempotency_key");
  return { idempotencyKey, payload: email };
}

function canonicalEmailRequest(input: SendEmailInput): string {
  return JSON.stringify({
    from: input.from,
    html: input.html,
    replyTo: input.replyTo,
    cc: input.cc,
    bcc: input.bcc,
    headers: input.headers,
    scheduledAt: input.scheduledAt?.toISOString() ?? null,
    subject: input.subject,
    tags: input.tags,
    text: input.text,
    to: input.to,
    ...(input.attachments.length === 0
      ? {}
      : {
          attachments: input.attachments.map((attachment) => ({
            contentId: attachment.contentId,
            contentSha256: attachment.contentSha256,
            contentType: attachment.contentType,
            filename: attachment.filename,
            size: attachment.size,
          })),
        }),
  });
}

/**
 * Hash normalized send fields using the current versioned idempotency identity.
 * Include recipients, custom headers, tags, the exact requested schedule, and
 * attachment digests/metadata (including CID), rather than raw attachment bytes.
 * Use matchesEmailRequestHash when checking stored hashes from older writers.
 */
export function emailRequestHash(input: SendEmailInput): string {
  // Domain separation keeps new unscheduled identities out of the legacy
  // null-schedule equivalence class, without changing the stored hash format.
  return createHash("sha256")
    .update("paperboy:email-request:v2\0")
    .update(canonicalEmailRequest(input))
    .digest("hex");
}

export function matchesEmailRequestHash(
  input: SendEmailInput,
  stored: { createdAt: Date; requestHash: string | null },
  legacyCreatedBefore?: string,
): boolean {
  if (stored.requestHash === emailRequestHash(input)) return true;
  const legacyHash = (candidate: SendEmailInput) =>
    createHash("sha256").update(canonicalEmailRequest(candidate)).digest("hex");
  if (stored.requestHash === legacyHash(input)) return true;

  // Unversioned unscheduled writes from the stable-identity release are
  // indistinguishable from older hashes. Only an operator-verified cutoff can
  // authorize the relaxed fallback. Missing/malformed configuration fails shut.
  if (!legacyCreatedBefore) return false;
  const cutoff = new Date(legacyCreatedBefore);
  if (
    !Number.isFinite(cutoff.getTime()) ||
    cutoff.toISOString() !== legacyCreatedBefore ||
    stored.createdAt.getTime() >= cutoff.getTime()
  ) return false;

  // Legacy writers discarded near/past instants before hashing. Their exact
  // requested instant cannot be recovered. Bound that old equivalence class to
  // the original row's creation time; retry-time now would widen it indefinitely.
  return (
    effectiveScheduledAt(input.scheduledAt, stored.createdAt) === null &&
    stored.requestHash === legacyHash({ ...input, scheduledAt: null })
  );
}
