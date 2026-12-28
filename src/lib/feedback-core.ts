import { createHash } from "node:crypto";
import {
  simpleParser,
  type AddressObject,
  type ParsedMail,
  type SimpleParserOptions,
  type StructuredHeader,
} from "mailparser";
import { normalizeEmailAddress } from "@/lib/email-core";

export const MAX_FEEDBACK_REPORT_BYTES = 10 * 1024 * 1024;
export const MAX_FEEDBACK_REPORT_BASE64_LENGTH =
  Math.ceil(MAX_FEEDBACK_REPORT_BYTES / 3) * 4;
const MAX_ORIGINAL_HEADERS_BYTES = 64 * 1024;
const MAX_ORIGINAL_MESSAGE_PARTS = 10;
const MAX_REPORT_STATUS_PART_BYTES = 256 * 1024;
const MAX_REPORT_STATUS_PARTS = 10;
const MAX_HEADER_BLOCKS = 200;

export const FEEDBACK_CLASSIFICATIONS = [
  "hard_bounce",
  "soft_bounce",
  "complaint",
] as const;

export type FeedbackClassification =
  (typeof FEEDBACK_CLASSIFICATIONS)[number];

export type ParsedFeedbackOutcome = {
  classification: FeedbackClassification;
  /** Whom the sender wrote to, if the address that failed is another. */
  mailedTo?: string;
  messageId: string;
  recipient: string;
  status: string | null;
};

export type ParsedFeedbackReport = {
  outcomes: ParsedFeedbackOutcome[];
  reportSha256: string;
};

export type FeedbackErrorCode =
  | "INVALID_REPORT"
  | "MEMBERSHIP_REQUIRED"
  | "NO_MATCHING_MESSAGE"
  | "REPORT_TOO_LARGE";

export class FeedbackError extends Error {
  constructor(readonly code: FeedbackErrorCode) {
    super(code);
    this.name = "FeedbackError";
  }
}

type HeaderFields = Map<string, string[]>;

function pushField(fields: HeaderFields, name: string, value: string): void {
  const normalized = name.toLowerCase();
  const trimmed = value.trim();
  const existing = fields.get(normalized);
  if (existing) {
    existing.push(trimmed);
  } else {
    fields.set(normalized, [trimmed]);
  }
}

function headerBlockBuffer(content: Buffer, maxBytes: number): Buffer {
  const limit = Math.min(content.length, maxBytes);
  let lineStart = 0;

  for (let index = 0; index < limit; index += 1) {
    if (content[index] !== 0x0a) continue;
    const lineEnd =
      index > lineStart && content[index - 1] === 0x0d ? index - 1 : index;
    if (lineEnd === lineStart) {
      return content.subarray(0, lineStart);
    }
    lineStart = index + 1;
  }

  return content.subarray(0, limit);
}

function parseHeaderBlocks(content: Buffer, headersOnly = false): HeaderFields[] {
  if (!headersOnly && content.length > MAX_REPORT_STATUS_PART_BYTES) {
    throw new FeedbackError("INVALID_REPORT");
  }
  const blocks: HeaderFields[] = [];
  let current = new Map<string, string[]>();
  let currentName: string | null = null;
  const source = headersOnly
    ? headerBlockBuffer(content, MAX_ORIGINAL_HEADERS_BYTES)
    : content;

  const finish = () => {
    if (current.size > 0) {
      if (blocks.length >= MAX_HEADER_BLOCKS) {
        throw new FeedbackError("INVALID_REPORT");
      }
      blocks.push(current);
    }
    current = new Map<string, string[]>();
    currentName = null;
  };

  for (const line of source.toString("utf8").split(/\r?\n/)) {
    if (line.length === 0) {
      finish();
      if (headersOnly) break;
      continue;
    }

    if (/^[ \t]/.test(line) && currentName) {
      const values = current.get(currentName);
      const index = (values?.length ?? 1) - 1;

      if (values && index >= 0) {
        values[index] = `${values[index]} ${line.trim()}`;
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
    pushField(current, currentName, line.slice(separator + 1));
  }

  finish();
  return blocks;
}

function firstField(fields: HeaderFields, name: string): string | null {
  return fields.get(name.toLowerCase())?.[0] ?? null;
}

function uuidFrom(value: string | null): string | null {
  if (!value) return null;
  const match = /(?:^|[^0-9a-f])([0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})(?:[^0-9a-f]|$)/i.exec(
    value,
  );
  return match?.[1]?.toLowerCase() ?? null;
}

function correlationMessageIds(blocks: HeaderFields[]): string[] {
  return blocks.flatMap((block) =>
    ["original-envelope-id", "original-message-id", "x-paperboy-message-id", "message-id"]
      .flatMap((name) => (block.get(name) ?? []).flatMap((value) => uuidFrom(value) ?? [])),
  );
}

function addressValues(value: AddressObject | AddressObject[] | undefined) {
  if (!value) return [];
  return (Array.isArray(value) ? value : [value]).flatMap((entry) =>
    entry.value.flatMap((address) => address.address ?? []),
  );
}

async function originalMessageMetadata(mail: ParsedMail): Promise<{
  deliveryStatusBlocks: HeaderFields[];
  feedbackReportBlocks: HeaderFields[];
  messageIds: string[];
  recipients: string[];
}> {
  const deliveryStatusBlocks: HeaderFields[] = [];
  const feedbackReportBlocks: HeaderFields[] = [];
  const messageIds: string[] = [];
  const recipients: string[] = [];
  let originalParts = 0;
  let statusParts = 0;
  const parserOptions = {
    keepDeliveryStatus: true,
    maxHtmlLengthToParse: MAX_ORIGINAL_HEADERS_BYTES,
    skipHtmlToText: true,
    skipImageLinks: true,
    skipTextLinks: true,
    skipTextToHtml: true,
  } as SimpleParserOptions & { keepDeliveryStatus: boolean };

  for (const attachment of mail.attachments) {
    const attachmentType = attachment.contentType.toLowerCase();
    // DSN/ARF parts contain structured fields across multiple blocks. Original
    // messages contribute only their first header block, never body text or
    // unrelated attachments, even when those contain header-looking lines.
    if (
      attachmentType === "message/delivery-status" ||
      attachmentType === "message/feedback-report"
    ) {
      statusParts += 1;
      if (statusParts > MAX_REPORT_STATUS_PARTS) {
        throw new FeedbackError("INVALID_REPORT");
      }
      const blocks = parseHeaderBlocks(attachment.content);
      if (
        deliveryStatusBlocks.length + feedbackReportBlocks.length + blocks.length >
        MAX_HEADER_BLOCKS
      ) {
        throw new FeedbackError("INVALID_REPORT");
      }
      if (attachmentType === "message/delivery-status") {
        deliveryStatusBlocks.push(...blocks);
      } else {
        feedbackReportBlocks.push(...blocks);
      }
      messageIds.push(...correlationMessageIds(blocks));
      continue;
    }

    if (
      attachmentType !== "message/rfc822" &&
      attachmentType !== "text/rfc822-headers"
    ) {
      continue;
    }

    originalParts += 1;
    if (originalParts > MAX_ORIGINAL_MESSAGE_PARTS) {
      throw new FeedbackError("INVALID_REPORT");
    }

    const headerSlice = headerBlockBuffer(
      attachment.content,
      MAX_ORIGINAL_HEADERS_BYTES,
    );
    messageIds.push(...correlationMessageIds(parseHeaderBlocks(headerSlice, true)));
    try {
      const original = await simpleParser(
        Buffer.concat([headerSlice, Buffer.from("\r\n\r\n", "ascii")]),
        parserOptions,
      );
      recipients.push(
        ...[
          ...addressValues(original.to),
          ...addressValues(original.cc),
          ...addressValues(original.bcc),
        ].flatMap((value) => normalizeEmailAddress(value) ?? []),
      );
    } catch {
      // Explicit header scanning above remains available for truncated reports.
    }
  }

  return {
    deliveryStatusBlocks,
    feedbackReportBlocks,
    messageIds: [...new Set(messageIds)],
    recipients: [...new Set(recipients)],
  };
}

function typedAddress(value: string | null): string | null {
  if (!value) return null;
  const separator = value.indexOf(";");
  const candidate = (separator >= 0 ? value.slice(separator + 1) : value)
    .trim()
    .replace(/^<|>$/g, "");
  return normalizeEmailAddress(candidate);
}

function contentType(mail: ParsedMail): {
  reportType: string | null;
  value: string | null;
} {
  const header = mail.headers.get("content-type");

  if (!header || typeof header === "string" || Array.isArray(header)) {
    return { reportType: null, value: null };
  }

  if (!("value" in header) || !("params" in header)) {
    return { reportType: null, value: null };
  }

  const { params, value } = header as StructuredHeader;
  return {
    reportType: params["report-type"]?.toLowerCase() ?? null,
    value: value.toLowerCase(),
  };
}

function uniqueMessageId(ids: string[]): string {
  const unique = [...new Set(ids)];

  if (unique.length !== 1) {
    throw new FeedbackError("INVALID_REPORT");
  }

  return unique[0];
}

function parseDsn(
  blocks: HeaderFields[],
  messageIds: string[],
): ParsedFeedbackOutcome[] {
  const ids = [
    ...messageIds,
    ...blocks.flatMap((block) => uuidFrom(firstField(block, "original-envelope-id")) ?? []),
  ];
  const messageId = uniqueMessageId(ids);
  const outcomes: ParsedFeedbackOutcome[] = [];

  for (const block of blocks) {
    const action = firstField(block, "action")?.toLowerCase() ?? null;
    // RFC 3464 lets a comment follow, as in "5.1.1 (user unknown)".
    const status = firstField(block, "status")?.replace(/\(.*$/s, "").trim() ?? null;
    const mailedTo = typedAddress(firstField(block, "original-recipient"));
    const recipient = typedAddress(firstField(block, "final-recipient")) ?? mailedTo;

    if (!recipient || !status || !/^[45]\.[0-9]{1,3}\.[0-9]{1,3}$/.test(status)) {
      continue;
    }

    if (action !== "failed" && action !== "delayed") {
      continue;
    }

    outcomes.push({
      classification:
        action === "failed" && status.startsWith("5.")
          ? "hard_bounce"
          : "soft_bounce",
      ...(mailedTo && mailedTo !== recipient ? { mailedTo } : {}),
      messageId,
      recipient,
      status,
    });
  }

  return outcomes;
}

function parseArf(
  blocks: HeaderFields[],
  messageIds: string[],
  originalRecipients: string[],
): ParsedFeedbackOutcome[] {
  const feedbackTypes = blocks.flatMap(
    (block) => firstField(block, "feedback-type")?.toLowerCase() ?? [],
  );

  if (
    feedbackTypes.length === 0 ||
    feedbackTypes.some((value) => !["abuse", "fraud", "other", "virus"].includes(value))
  ) {
    return [];
  }

  const ids = [
    ...messageIds,
    ...blocks.flatMap((block) => uuidFrom(firstField(block, "original-envelope-id")) ?? []),
  ];
  const messageId = uniqueMessageId(ids);
  const reportedRecipients = blocks.flatMap((block) =>
    (block.get("original-rcpt-to") ?? []).flatMap(
      (value) => typedAddress(value) ?? [],
    ),
  );
  const explicitRecipients = [...new Set(reportedRecipients)];
  const fallbackRecipients = [...new Set(originalRecipients)];
  const recipients =
    explicitRecipients.length > 0
      ? explicitRecipients
      : fallbackRecipients.length === 1
        ? fallbackRecipients
        : [];

  return recipients.map((recipient) => ({
    classification: "complaint",
    messageId,
    recipient,
    status: null,
  }));
}

export function decodeFeedbackReportBase64(value: unknown): Buffer {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > MAX_FEEDBACK_REPORT_BASE64_LENGTH ||
    value.length % 4 !== 0 ||
    !/^[A-Za-z0-9+/]+={0,2}$/.test(value)
  ) {
    throw new FeedbackError(
      typeof value === "string" && value.length > MAX_FEEDBACK_REPORT_BASE64_LENGTH
        ? "REPORT_TOO_LARGE"
        : "INVALID_REPORT",
    );
  }

  const decoded = Buffer.from(value, "base64");

  if (
    decoded.length === 0 ||
    decoded.length > MAX_FEEDBACK_REPORT_BYTES ||
    decoded.toString("base64") !== value
  ) {
    throw new FeedbackError(
      decoded.length > MAX_FEEDBACK_REPORT_BYTES
        ? "REPORT_TOO_LARGE"
        : "INVALID_REPORT",
    );
  }

  return decoded;
}

export async function parseFeedbackReport(
  raw: Buffer,
): Promise<ParsedFeedbackReport> {
  if (raw.length === 0) {
    throw new FeedbackError("INVALID_REPORT");
  }

  if (raw.length > MAX_FEEDBACK_REPORT_BYTES) {
    throw new FeedbackError("REPORT_TOO_LARGE");
  }

  let mail: ParsedMail;

  try {
    mail = await simpleParser(raw, {
      keepDeliveryStatus: true,
      maxHtmlLengthToParse: MAX_FEEDBACK_REPORT_BYTES,
      skipHtmlToText: true,
      skipImageLinks: true,
      skipTextLinks: true,
      skipTextToHtml: true,
    } as SimpleParserOptions & { keepDeliveryStatus: boolean });
  } catch {
    throw new FeedbackError("INVALID_REPORT");
  }

  const type = contentType(mail);

  if (type.value !== "multipart/report") {
    throw new FeedbackError("INVALID_REPORT");
  }

  const original = await originalMessageMetadata(mail);
  let outcomes: ParsedFeedbackOutcome[];

  if (type.reportType === "delivery-status") {
    outcomes = parseDsn(original.deliveryStatusBlocks, original.messageIds);
  } else if (type.reportType === "feedback-report") {
    outcomes = parseArf(
      original.feedbackReportBlocks,
      original.messageIds,
      original.recipients,
    );
  } else {
    throw new FeedbackError("INVALID_REPORT");
  }

  const uniqueOutcomes: ParsedFeedbackOutcome[] = [];
  const seenOutcomes = new Set<string>();
  for (const outcome of outcomes) {
    const key = `${outcome.classification}\0${outcome.messageId}\0${outcome.recipient}\0${outcome.mailedTo ?? ""}`;
    if (seenOutcomes.has(key)) continue;
    seenOutcomes.add(key);
    uniqueOutcomes.push(outcome);
    if (uniqueOutcomes.length > 50) {
      throw new FeedbackError("INVALID_REPORT");
    }
  }

  if (uniqueOutcomes.length === 0) {
    throw new FeedbackError("INVALID_REPORT");
  }

  return {
    outcomes: uniqueOutcomes,
    reportSha256: createHash("sha256").update(raw).digest("hex"),
  };
}
