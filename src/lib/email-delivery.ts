import MailComposer from "nodemailer/lib/mail-composer";
import { encodeWord } from "nodemailer/lib/mime-funcs";
import { parseMailbox } from "@/lib/email-core";
import { mimeContentIds, rewriteMimeCidReferences } from "@/lib/mime-content-ids";

/** Cloudflare Email Service total message limit (body + attachments). */
export const CLOUDFLARE_EMAIL_MAX_BYTES = 25 * 1024 * 1024;
/** Cloudflare's SMTP relay still caps the MIME-encoded message at 5 MiB. */
export const CLOUDFLARE_EMAIL_SMTP_MAX_BYTES = 5 * 1024 * 1024;
/** Cloudflare Email Service recipient limit across to, cc and bcc. */
export const CLOUDFLARE_EMAIL_MAX_RECIPIENTS = 50;

export type DeliveryAttachment = {
  content: Buffer;
  contentId?: string | null;
  contentType: string;
  filename: string;
};

export type DeliveryMessage = {
  attachments: DeliveryAttachment[];
  bcc?: string[];
  cc?: string[];
  from: string;
  headers?: Record<string, string>;
  html: string | null;
  replyTo?: string[];
  subject: string;
  text: string | null;
  to: string[];
};

export class DeliveryProviderError extends Error {
  constructor(readonly code: "MESSAGE_TOO_LARGE" | "TOO_MANY_RECIPIENTS") {
    super(code);
    this.name = "DeliveryProviderError";
  }
}

type MimeMessage = DeliveryMessage & {
  date?: Date;
  extraHeaders?: Record<string, string>;
  messageId?: string;
};

/** The structured form, so that nodemailer does not re-parse the name. */
function mimeAddress(value: string): string | { address: string; name: string } {
  const mailbox = parseMailbox(value);
  return mailbox ? { address: mailbox.address, name: mailbox.name ?? "" } : value;
}

/**
 * An address as ASCII header text, for provider APIs that take one string.
 * Amazon SES requires a name with other characters as a MIME encoded word.
 */
export function asciiMailbox(value: string): string {
  const mailbox = parseMailbox(value);
  if (!mailbox) return value;
  const { address, name } = mailbox;
  if (name === null) return address;
  if (/^[\w ]+$/.test(name)) return `${name} <${address}>`;
  if (/^[\x20-\x7e]+$/.test(name)) {
    return `"${name.replace(/["\\]/g, "\\$&")}" <${address}>`;
  }
  return `${encodeWord(name, "B", 52)} <${address}>`;
}

/**
 * Build unsigned delivery MIME from validated semantic fields and attachment
 * bytes, preserving CC, reply-to, custom headers, and inline CIDs. BCC stays out
 * of MIME; adapters must supply envelope recipients separately. Extra internal
 * headers override matching custom keys, and file/URL loading is disabled.
 */
export function buildSmtpMimeMessage(message: MimeMessage): Promise<Buffer> {
  return buildMimeMessage(message, false);
}

// For authorized owner downloads only; delivery must never include Bcc headers.
export function buildArchiveMimeMessage(message: MimeMessage): Promise<Buffer> {
  return buildMimeMessage(message, true);
}

/**
 * Build unsigned MIME from validated fields and already-loaded attachment bytes.
 * Map non-ASCII inline labels and matching HTML references only in the composed
 * message, preserving the caller's logical labels, HTML, and attachment bytes.
 * Truthy labels mark inline attachments; absent labels remain ordinary attachments
 * and null HTML omits the HTML part. Resolve to the composed MIME Buffer.
 * File/URL loading is disabled and extraHeaders override matching custom keys.
 * keepBcc is reserved for authorized owner archives; SMTP callers pass false and
 * supply envelope recipients separately. Composition failures reject the promise.
 */
async function buildMimeMessage(
  message: MimeMessage,
  keepBcc: boolean,
): Promise<Buffer> {
  const cc = message.cc ?? [];
  const bcc = message.bcc ?? [];
  const customHeaders = message.headers ?? {};
  const extraHeaders = message.extraHeaders ?? {};
  const extraHeaderNames = new Set(
    Object.keys(extraHeaders).map((name) => name.toLowerCase()),
  );
  const mergedHeaders: Record<string, string> = {};
  for (const [name, value] of Object.entries(customHeaders)) {
    if (!extraHeaderNames.has(name.toLowerCase())) {
      Object.defineProperty(mergedHeaders, name, {
        configurable: true,
        enumerable: true,
        value,
        writable: true,
      });
    }
  }
  for (const [name, value] of Object.entries(extraHeaders)) {
    Object.defineProperty(mergedHeaders, name, {
      configurable: true,
      enumerable: true,
      value,
      writable: true,
    });
  }
  const contentIds = mimeContentIds(
    message.attachments.map((attachment) => attachment.contentId),
  );
  const composer = new MailComposer({
    attachments: message.attachments.map((attachment) => ({
      ...(attachment.contentId
        ? {
            cid: contentIds.get(attachment.contentId) ?? attachment.contentId,
            contentDisposition: "inline" as const,
          }
        : { contentDisposition: "attachment" as const }),
      content: attachment.content,
      contentType: attachment.contentType,
      filename: attachment.filename,
    })),
    bcc: bcc.length > 0 ? bcc.map(mimeAddress) : undefined,
    cc: cc.length > 0 ? cc.map(mimeAddress) : undefined,
    date: message.date,
    disableFileAccess: true,
    disableUrlAccess: true,
    from: mimeAddress(message.from),
    headers: mergedHeaders,
    html:
      message.html === null
        ? undefined
        : rewriteMimeCidReferences(message.html, contentIds),
    messageId: message.messageId,
    replyTo:
      message.replyTo && message.replyTo.length > 0
        ? message.replyTo.map(mimeAddress)
        : undefined,
    subject: message.subject,
    text: message.text ?? undefined,
    to: message.to.map(mimeAddress),
  });

  const mime = composer.compile();
  mime.keepBcc = keepBcc;
  // RFC 5322 lines end in CRLF; bodies otherwise keep the caller's bare LFs.
  mime.newline = "windows";
  return mime.build();
}

/**
 * Enforce Cloudflare Email Service limits: at most 50 recipients across
 * to/cc/bcc, and at most 25 MiB in total, counting attachment bytes (before
 * any transfer encoding), bodies, subject, addresses and headers.
 */
export function assertCloudflareEmailLimits(message: DeliveryMessage): void {
  const recipients =
    message.to.length + (message.cc?.length ?? 0) + (message.bcc?.length ?? 0);
  if (recipients > CLOUDFLARE_EMAIL_MAX_RECIPIENTS) {
    throw new DeliveryProviderError("TOO_MANY_RECIPIENTS");
  }

  const text = (value: string | null | undefined) =>
    value ? Buffer.byteLength(value, "utf8") : 0;
  let total =
    text(message.from) +
    text(message.subject) +
    text(message.html) +
    text(message.text) +
    [...message.to, ...(message.cc ?? []), ...(message.bcc ?? []), ...(message.replyTo ?? [])]
      .reduce((sum, address) => sum + text(address), 0) +
    Object.entries(message.headers ?? {})
      .reduce((sum, [name, value]) => sum + text(name) + text(value), 0);
  for (const attachment of message.attachments) {
    total +=
      attachment.content.byteLength +
      text(attachment.filename) +
      text(attachment.contentType) +
      text(attachment.contentId);
  }
  if (total > CLOUDFLARE_EMAIL_MAX_BYTES) {
    throw new DeliveryProviderError("MESSAGE_TOO_LARGE");
  }
}

/**
 * Convert validated fields into Cloudflare's unsigned structured send payload,
 * including envelope BCC, reply_to, custom headers, and Base64/CID attachments.
 * Omit absent optional fields and leave Date/signing to the provider. This does
 * not submit mail; throw MESSAGE_TOO_LARGE above 25 MiB total and
 * TOO_MANY_RECIPIENTS above 50 recipients (`assertCloudflareEmailLimits`).
 */
export function prepareCloudflareEmailMessage(message: DeliveryMessage) {
  assertCloudflareEmailLimits(message);
  const cc = message.cc ?? [];
  const bcc = message.bcc ?? [];
  const customHeaders = message.headers ?? {};
  return {
    attachments: message.attachments.map((attachment) => ({
      content: attachment.content.toString("base64"),
      ...(attachment.contentId
        ? {
            content_id: attachment.contentId,
            disposition: "inline" as const,
          }
        : { disposition: "attachment" as const }),
      filename: attachment.filename,
      type: attachment.contentType,
    })),
    ...(bcc.length > 0 ? { bcc } : {}),
    ...(cc.length > 0 ? { cc } : {}),
    from: message.from,
    ...(Object.keys(customHeaders).length > 0
      ? { headers: customHeaders }
      : {}),
    ...(message.html === null ? {} : { html: message.html }),
    ...(message.replyTo && message.replyTo.length > 0
      ? { reply_to: message.replyTo }
      : {}),
    subject: message.subject,
    ...(message.text === null ? {} : { text: message.text }),
    to: message.to,
  };
}
