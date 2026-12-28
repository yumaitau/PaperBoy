import { createHash } from "node:crypto";
import { simpleParser, type AddressObject, type Attachment } from "mailparser";
import {
  EmailError,
  mailboxAddress,
  parseEmailAddressField,
  type EmailAttachment,
  type EmailValidationIssue,
} from "@/lib/email-core";
import { contentBytes, fitBytes, MAX_ROW_CONTENT_BYTES } from "@/lib/row-size";

export const MAX_INBOUND_RAW_BYTES = 2 * 1024 * 1024;

export type InboundEmailInput = {
  attachments: EmailAttachment[];
  bcc: string[];
  cc: string[];
  contentSha256: string;
  from: string;
  html: string | null;
  replyTo: string[];
  rfc822MessageId: string | null;
  subject: string;
  text: string | null;
  to: string[];
};

function isRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

export const MAX_INBOUND_MIME_RECIPIENTS = 500;
const MAX_INBOUND_NAME_LENGTH = 200;
const MAX_INBOUND_ADDRESS_LENGTH = 320;

/** One line without control characters, cut without splitting a character. */
function singleLine(value: string, maxLength: number): string {
  const line = value.replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, maxLength);
  return /[\ud800-\udbff]$/.test(line) ? line.slice(0, -1) : line;
}

/**
 * How a received address is stored. The rules for sending must not decide which
 * mail is accepted: "Doe, Jane" and `ann.@example.jp` are both in real use, and
 * refusing them bounces the message.
 */
function receivedMailbox(entry: { address?: string; name?: string }): string | null {
  const given = singleLine((entry.address ?? "").replace(/[<>]/g, ""), MAX_INBOUND_ADDRESS_LENGTH + 1);
  if (!given.includes("@") || given.length > MAX_INBOUND_ADDRESS_LENGTH) return null;
  const address = parseEmailAddressField(given)?.address ?? given;
  // Cut first: the sender chooses the length, and cleaning takes time.
  const name = singleLine(
    (entry.name ?? "").slice(0, 5 * MAX_INBOUND_NAME_LENGTH).replace(/[\s<>]+/g, " "),
    MAX_INBOUND_NAME_LENGTH,
  );
  if (!name) return address;
  return /[,;@]/.test(name)
    ? `"${name.replace(/["\\]/g, "\\$&")}" <${address}>`
    : `${name} <${address}>`;
}

function formattedAddresses(
  value: AddressObject | AddressObject[] | undefined,
  maxCount = MAX_INBOUND_MIME_RECIPIENTS,
) {
  const groups = value === undefined ? [] : Array.isArray(value) ? value : [value];
  const formatted: string[] = [];
  for (const group of groups) {
    // "Board: ann@example.com, bo@example.com;" is one entry with people in it.
    for (const entry of (group.value ?? []).flatMap((listed) => listed.group ?? [listed])) {
      if (formatted.length >= maxCount) return formatted;
      const mailbox = receivedMailbox(entry);
      if (mailbox) formatted.push(mailbox);
    }
  }
  return formatted;
}

const MAX_INBOUND_JSON_RECIPIENTS = 100;

function parseAddressInput(
  value: unknown,
  field: string,
  issues: EmailValidationIssue[],
): string[] {
  if (value === undefined) return [];
  const values = typeof value === "string" ? [value] : Array.isArray(value) ? value : null;
  if (!values) {
    issues.push({ field, message: "Enter one address or an array of addresses." });
    return [];
  }
  if (values.length > MAX_INBOUND_JSON_RECIPIENTS) {
    issues.push({
      field,
      message: `Provide at most ${MAX_INBOUND_JSON_RECIPIENTS} addresses.`,
    });
    return [];
  }

  return values.flatMap((candidate, index) => {
    const parsed = parseEmailAddressField(candidate);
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

function normalizeMessageId(value: unknown): string | null {
  if (typeof value !== "string" || /[\u0000-\u001f\u007f]/.test(value)) {
    return null;
  }
  const trimmed = value.trim().replace(/^<|>$/g, "").trim();
  if (trimmed.length < 3 || trimmed.length > 998) {
    return null;
  }
  return trimmed;
}

/**
 * Cut the bodies to what one row can hold. A message in an older alphabet takes
 * twice the room once stored, and refusing it would have the sender try again
 * for days. The text goes first: it is the shorter, and readable by itself.
 */
function fitRow<T extends Omit<InboundEmailInput, "contentSha256">>(email: T): T {
  const { bcc, cc, from, html, replyTo, rfc822MessageId, subject, text, to } = email;
  const room = MAX_ROW_CONTENT_BYTES - contentBytes(bcc, cc, from, replyTo, rfc822MessageId, subject, to);
  if (contentBytes(html, text) <= room) return email;
  const forText = Math.max(room - contentBytes(html), Math.floor(room / 2));
  const fittedText = text === null ? null : fitBytes(text, forText);
  return {
    ...email,
    html: html === null ? null : fitBytes(html, room - contentBytes(fittedText)),
    text: fittedText,
  };
}

export function inboundEmailHash(
  input: Omit<InboundEmailInput, "contentSha256" | "attachments">,
) {
  return createHash("sha256")
    .update(
      JSON.stringify({
        bcc: input.bcc,
        cc: input.cc,
        from: input.from,
        html: input.html,
        // Only where there is one, or a repeat of what was stored before looks new.
        ...(input.replyTo.length > 0 ? { replyTo: input.replyTo } : {}),
        rfc822MessageId: input.rfc822MessageId,
        subject: input.subject,
        text: input.text,
        to: input.to,
      }),
    )
    .digest("hex");
}

export async function parseInboundEmailInput(
  value: unknown,
  envelopeRecipients: string[] = [],
): Promise<InboundEmailInput> {
  if (!isRecord(value)) {
    throw new EmailError("VALIDATION_ERROR", [
      { field: "body", message: "Must be a JSON object." },
    ]);
  }

  // The mail Worker passes the original bytes; JSON callers can only send text.
  if (typeof value.email === "string" || value.email instanceof Uint8Array) {
    return parseInboundMime(value.email, envelopeRecipients);
  }

  const issues: EmailValidationIssue[] = [];
  const from = parseEmailAddressField(value.from);
  if (!from) {
    issues.push({
      field: "from",
      message: "Enter the original sender address.",
    });
  }

  const to = parseAddressInput(value.to, "to", issues);
  if (to.length === 0) {
    issues.push({
      field: "to",
      message: "Provide at least one recipient address.",
    });
  }

  const subject =
    typeof value.subject === "string" &&
    value.subject.trim().length > 0 &&
    value.subject.length <= 998 &&
    !/[\u0000-\u001f\u007f]/.test(value.subject)
      ? value.subject
      : null;
  if (!subject) {
    issues.push({
      field: "subject",
      message: "Enter a single-line subject of at most 998 characters.",
    });
  }

  const html = typeof value.html === "string" ? value.html : null;
  const text = typeof value.text === "string" ? value.text : null;
  if (!(html && html.length > 0) && !(text && text.length > 0)) {
    issues.push({
      field: "body",
      message: "Provide non-empty html or text content.",
    });
  }

  const cc = parseAddressInput(value.cc, "cc", issues);
  const bcc = parseAddressInput(value.bcc, "bcc", issues);
  const replyTo = parseAddressInput(value.reply_to, "reply_to", issues);

  if (issues.length > 0 || !from || !subject) {
    throw new EmailError("VALIDATION_ERROR", issues.slice(0, 100));
  }

  const parsed = fitRow({
    attachments: [],
    bcc,
    cc,
    from: from.formatted,
    html,
    replyTo,
    rfc822MessageId: normalizeMessageId(value.message_id),
    subject,
    text,
    to,
  });

  return {
    ...parsed,
    contentSha256: inboundEmailHash(parsed),
  };
}

/**
 * Parse one RFC 822 message. Pass bytes whenever they are available: 8-bit mail
 * may use any charset, and decoding it to a string first destroys the content.
 *
 * Mail without a subject, a body, or a To header is ordinary: a reply that is
 * only a photo, scanner output, a Bcc. Only a missing sender is refused.
 * `envelopeRecipients` stand in when no To header names anyone.
 */
export async function parseInboundMime(
  raw: string | Uint8Array,
  envelopeRecipients: string[] = [],
): Promise<InboundEmailInput> {
  const bytes =
    typeof raw === "string"
      ? Buffer.from(raw, "utf8")
      : Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
  if (bytes.length === 0) {
    throw new EmailError("VALIDATION_ERROR", [
      { field: "email", message: "Provide a raw RFC 822 message." },
    ]);
  }

  if (bytes.length > MAX_INBOUND_RAW_BYTES) {
    throw new EmailError("ATTACHMENTS_TOO_LARGE");
  }

  let mail;
  try {
    mail = await simpleParser(bytes, {
      maxHtmlLengthToParse: MAX_INBOUND_RAW_BYTES,
      skipHtmlToText: true,
      skipImageLinks: true,
      skipTextLinks: true,
      skipTextToHtml: true,
    });
  } catch {
    throw new EmailError("VALIDATION_ERROR", [
      { field: "email", message: "The raw message could not be parsed." },
    ]);
  }

  const from = formattedAddresses(mail.from, 1)[0];
  const visibleTo = formattedAddresses(mail.to);
  const to = visibleTo.length > 0 ? visibleTo : envelopeRecipients;
  const subject = singleLine(mail.subject ?? "", 998);
  // The parser gives "" for a part that is absent. Mail with neither has an
  // empty text body, since storage needs one of them.
  const html = mail.html || null;
  const text = mail.text || (html === null ? "" : null);
  const issues: EmailValidationIssue[] = [];

  if (!from) {
    issues.push({ field: "from", message: "The message is missing a From address." });
  }
  if (to.length === 0) {
    issues.push({ field: "to", message: "The message is missing a To address." });
  }

  if (issues.length > 0 || !from) {
    throw new EmailError("VALIDATION_ERROR", issues.slice(0, 100));
  }

  const parsed = fitRow({
    attachments: parseInboundAttachments(mail.attachments ?? []),
    bcc: formattedAddresses(mail.bcc),
    cc: formattedAddresses(mail.cc),
    from,
    html,
    replyTo: formattedAddresses(mail.replyTo),
    rfc822MessageId: normalizeMessageId(mail.messageId),
    subject,
    text,
    to,
  });

  return {
    ...parsed,
    contentSha256: createHash("sha256").update(bytes).digest("hex"),
  };
}

const MAX_INBOUND_ATTACHMENT_BYTES = 10 * 1024 * 1024;
const CONTENT_TYPE_PATTERN =
  /^[A-Za-z0-9!#$&^_.+-]+\/[A-Za-z0-9!#$&^_.+-]+$/;

/**
 * Bound mailparser's bracket-free, trimmed CID for received storage. Invalid
 * metadata becomes null so it cannot reject the message or attachment. Keep the
 * legacy C-locale storage domain (not the stricter outbound validation rules).
 */
function receivedContentId(cid: string | undefined): string | null {
  // PostgreSQL text cannot contain NUL; its C-locale check also rejects ASCII
  // whitespace, brackets and commas. Validate before truncating the identifier.
  if (!cid || /[\u0000\u0009-\u000d <>,]/.test(cid)) return null;

  let bounded = cid.slice(0, 256);
  // Keep the existing UTF-16 limit without creating a lone high surrogate.
  if (/[\ud800-\udbff]$/.test(bounded)) bounded = bounded.slice(0, -1);
  return bounded || null;
}

function parseInboundAttachments(attachments: Attachment[]): EmailAttachment[] {
  const parsed: EmailAttachment[] = [];
  let total = 0;

  for (const attachment of attachments) {
    const content = Buffer.isBuffer(attachment.content)
      ? attachment.content
      : Buffer.from(attachment.content ?? "");
    if (content.byteLength === 0) continue;

    const sanitizedFilename =
      typeof attachment.filename === "string"
        ? attachment.filename
            .replace(/[\u0000-\u001f\u007f]/g, "")
            .split(/[/\\]/)
            .pop()
            ?.trim() ?? ""
        : "";
    let boundedFilename =
      sanitizedFilename && sanitizedFilename !== "." && sanitizedFilename !== ".."
        ? sanitizedFilename.slice(0, 255)
        : "attachment";
    if (/[\ud800-\udbff]$/.test(boundedFilename)) {
      boundedFilename = boundedFilename.slice(0, -1) || "attachment";
    }
    const filename = boundedFilename;
    const normalizedContentType =
      typeof attachment.contentType === "string"
        ? (attachment.contentType.split(";")[0]?.trim().toLowerCase() ?? "")
        : "";
    const contentType = CONTENT_TYPE_PATTERN.test(normalizedContentType)
      ? normalizedContentType
      : "application/octet-stream";
    const contentId = receivedContentId(attachment.cid);

    total += content.byteLength;
    if (total > MAX_INBOUND_ATTACHMENT_BYTES) {
      throw new EmailError("ATTACHMENTS_TOO_LARGE");
    }

    parsed.push({
      content,
      contentId,
      contentSha256: createHash("sha256").update(content).digest("hex"),
      contentType,
      filename,
      size: content.byteLength,
    });

    if (parsed.length >= 100) break;
  }

  return parsed;
}

export function inboundEmailSummaryApiBody(record: {
  attachmentCount: number;
  cc: string[];
  createdAt: Date;
  from: string;
  id: string;
  messageId: string | null;
  replyTo: string[];
  subject: string;
  to: string[];
}) {
  return {
    attachment_count: record.attachmentCount,
    cc: record.cc,
    created_at: record.createdAt.toISOString(),
    from: mailboxAddress(record.from),
    id: record.id,
    message_id: record.messageId,
    object: "email" as const,
    reply_to: record.replyTo.map(mailboxAddress),
    subject: record.subject,
    to: record.to.map(mailboxAddress),
  };
}

export function inboundEmailApiBody(record: {
  bcc: string[];
  cc: string[];
  createdAt: Date;
  from: string;
  html: string | null;
  id: string;
  messageId: string | null;
  replyTo: string[];
  subject: string;
  text: string | null;
  to: string[];
}) {
  return {
    bcc: record.bcc,
    cc: record.cc,
    created_at: record.createdAt.toISOString(),
    from: mailboxAddress(record.from),
    html: record.html,
    id: record.id,
    message_id: record.messageId,
    object: "email" as const,
    reply_to: record.replyTo.map(mailboxAddress),
    subject: record.subject,
    text: record.text,
    to: record.to.map(mailboxAddress),
  };
}

export function inboundRecipientDomains(addresses: string[]): string[] {
  return [
    ...new Set(
      addresses.flatMap((address) => {
        const parsed = parseEmailAddressField(address);
        return parsed ? [parsed.domain] : [];
      }),
    ),
  ];
}

export const INBOUND_SINKHOLE_REASONS = ["bounce", "auto_reply"] as const;
export type InboundSinkholeReason = (typeof INBOUND_SINKHOLE_REASONS)[number];

export type DiscardedInboundEmail = {
  discarded: true;
  reason: InboundSinkholeReason;
};

export function isDiscardedInboundEmail(
  value: object,
): value is DiscardedInboundEmail {
  return "discarded" in value && value.discarded === true;
}

const MAX_INBOUND_HEADER_CHARS = 32 * 1024;
const BOUNCE_LOCAL_PARTS = new Set([
  "mail-daemon",
  "mailer-daemon",
  "mailerdaemon",
  "postmaster",
]);
const AUTO_REPLY_HEADER_NAMES = [
  "x-autogenerated",
  "x-autoreply",
  "x-autorespond",
] as const;

function firstHeader(headers: Map<string, string[]>, name: string): string | null {
  return headers.get(name)?.[0] ?? null;
}

function parseRawHeaders(raw: string): Map<string, string[]> {
  const prefix = raw.slice(0, MAX_INBOUND_HEADER_CHARS + 4);
  const headerEnd = prefix.search(/\r?\n\r?\n/);
  const block = (headerEnd === -1 ? prefix : prefix.slice(0, headerEnd)).slice(
    0,
    MAX_INBOUND_HEADER_CHARS,
  );
  const headers = new Map<string, string[]>();
  let currentName: string | null = null;

  for (const line of block.split(/\r?\n/)) {
    if (/^[ \t]/.test(line) && currentName) {
      const values = headers.get(currentName);
      if (values && values.length > 0) {
        values[values.length - 1] = `${values[values.length - 1]} ${line.trim()}`;
      }
      continue;
    }

    const separator = line.indexOf(":");
    if (separator <= 0) {
      currentName = null;
      continue;
    }

    currentName = line.slice(0, separator).trim().toLowerCase();
    if (!currentName) {
      currentName = null;
      continue;
    }

    const value = line.slice(separator + 1).trim();
    const existing = headers.get(currentName);
    if (existing) {
      existing.push(value);
    } else {
      headers.set(currentName, [value]);
    }
  }

  return headers;
}

/**
 * SES prepends its own Received header, so the top-most one is trustworthy.
 * For a single-recipient delivery it names the SMTP envelope recipient the
 * receipt rule accepted ("... by inbound-smtp.<region>.amazonaws.com ... for
 * <rcpt>;"). Sender-written To/Cc headers must not decide routing when this
 * is available.
 */
export function sesEnvelopeRecipient(raw: string): string | null {
  const top = parseRawHeaders(raw).get("received")?.[0];
  if (!top) return null;
  const sesHop = /\bby inbound-smtp\.[a-z0-9-]+\.amazonaws\.com\b/i.exec(top);
  if (!sesHop) return null;
  const afterSesHop = top.slice(sesHop.index + sesHop[0].length);
  const match = /\bfor\s+<?([^\s<>;]+@[^\s<>;]+)>?\s*;/i.exec(afterSesHop);
  if (!match?.[1]) return null;
  return parseEmailAddressField(match[1])?.address.toLowerCase() ?? null;
}

function bounceLocalPart(from: string | null): boolean {
  if (!from) return false;
  const parsed = parseEmailAddressField(from);
  const local = (parsed?.address.split("@")[0] ?? from)
    .trim()
    .replace(/^<|>$/g, "")
    .toLowerCase();
  return BOUNCE_LOCAL_PARTS.has(local) || /mailer-daemon/i.test(from);
}

// The phrasings mail systems use, from the start of the subject. People write
// "My parcel was returned to sender" and "Vacation rental enquiry".
const BOUNCE_SUBJECT =
  /^(?:undeliverable:|undelivered mail returned to sender|delivery status notification|mail delivery (?:failed|failure|system)|returned mail:|failure notice$)/i;
const AUTO_REPLY_SUBJECT =
  /^(?:(?:automatic|auto)[\s-]*reply|autoreply|out of (?:the )?office|vacation (?:reply|response|notice|message))\b/i;

function subjectLooksLikeBounce(subject: string | null): boolean {
  return BOUNCE_SUBJECT.test(subject?.trim() ?? "");
}

function subjectLooksLikeAutoReply(subject: string | null): boolean {
  return AUTO_REPLY_SUBJECT.test(subject?.trim() ?? "");
}

function inboundSinkholeReasonFromHeaders(
  headers: Map<string, string[]>,
): InboundSinkholeReason | null {
  const autoSubmitted = (firstHeader(headers, "auto-submitted") ?? "")
    .split(";")[0]
    ?.trim()
    .toLowerCase() ?? "";
  const contentType = (firstHeader(headers, "content-type") ?? "").toLowerCase();
  const from = firstHeader(headers, "from");
  const subject = firstHeader(headers, "subject");
  const precedence = (firstHeader(headers, "precedence") ?? "").trim().toLowerCase();
  const reportType = /multipart\/report/.test(contentType)
    ? /report-type\s*=\s*"?(delivery-status|feedback-report|disposition-notification)/i.exec(
        contentType,
      )?.[1] ?? null
    : null;
  // A subject alone must never discard mail that a person may have written.
  const sentByMachine =
    /^<\s*>$/.test((firstHeader(headers, "return-path") ?? "").trim()) ||
    ["bulk", "junk"].includes(precedence) ||
    headers.has("x-auto-response-suppress");

  if (
    reportType === "delivery-status" ||
    reportType === "feedback-report" ||
    reportType === "disposition-notification" ||
    firstHeader(headers, "x-failed-recipients") ||
    autoSubmitted === "auto-generated" ||
    bounceLocalPart(from) ||
    (sentByMachine && subjectLooksLikeBounce(subject))
  ) {
    return "bounce";
  }

  if (
    autoSubmitted === "auto-replied" ||
    autoSubmitted === "auto-notified" ||
    precedence === "auto_reply" ||
    AUTO_REPLY_HEADER_NAMES.some((name) => headers.has(name)) ||
    (sentByMachine && subjectLooksLikeAutoReply(subject))
  ) {
    return "auto_reply";
  }

  return null;
}

export function inboundSinkholeReasonFromRaw(
  raw: string,
): InboundSinkholeReason | null {
  if (raw.length === 0) return null;
  return inboundSinkholeReasonFromHeaders(parseRawHeaders(raw));
}

export function inboundSinkholeReasonFromFields(input: {
  from?: unknown;
  subject?: unknown;
}): InboundSinkholeReason | null {
  const from = typeof input.from === "string" ? input.from : null;
  const subject = typeof input.subject === "string" ? input.subject : null;

  if (bounceLocalPart(from) || subjectLooksLikeBounce(subject)) {
    return "bounce";
  }
  if (subjectLooksLikeAutoReply(subject)) {
    return "auto_reply";
  }
  return null;
}

export function inboundSinkholeReasonFromPayload(
  payload: unknown,
): InboundSinkholeReason | null {
  if (typeof payload === "string") {
    return inboundSinkholeReasonFromRaw(payload);
  }
  if (!isRecord(payload)) return null;
  if (typeof payload.email === "string") {
    return inboundSinkholeReasonFromRaw(payload.email);
  }
  if (payload.email instanceof Uint8Array) {
    // The checks only read ASCII header syntax, which latin1 maps one to one.
    return inboundSinkholeReasonFromRaw(Buffer.from(payload.email).toString("latin1"));
  }
  return inboundSinkholeReasonFromFields({
    from: payload.from,
    subject: payload.subject,
  });
}
