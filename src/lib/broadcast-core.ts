import { normalizeEmailAddress } from "@/lib/email-core";
import {
  MAX_TEMPLATE_BODY_LENGTH,
  MAX_TEMPLATE_SUBJECT_LENGTH,
  previewTemplate,
  TemplateError,
  templateVariablePaths,
} from "@/lib/template-core";

export const MAX_BROADCAST_NAME_LENGTH = 120;

export const BROADCAST_STATUSES = [
  "scheduled",
  "running",
  "paused",
  "completed",
  "cancelled",
] as const;
export type BroadcastStatus = (typeof BROADCAST_STATUSES)[number];

/** Why PaperBoy itself, rather than a person, is holding a broadcast back. */
export const BROADCAST_HOLD_REASONS = [
  "domain_not_verified",
  "sender_not_allowed",
  "sending_unavailable",
] as const;
export type BroadcastHoldReason = (typeof BROADCAST_HOLD_REASONS)[number];

export const BROADCAST_HOLD_MESSAGES: Record<BroadcastHoldReason, string> = {
  domain_not_verified:
    "PaperBoy paused this broadcast because its sender domain is no longer accepted for sending. Put the domain right, then resume to reach everyone still pending.",
  sender_not_allowed:
    "PaperBoy paused this broadcast because the member or API key that created it may no longer send broadcasts. Take it over to send it to everyone still pending under your own account, or restore that access and resume.",
  sending_unavailable:
    "PaperBoy cannot send at the moment. Ask the operator to check the email provider, rate limits, and signing keys. It tries again every five minutes, and nobody is skipped.",
};

/** Somebody else has taken over the recipient whose email is being made, or taken them off. */
export class BroadcastLeaseLostError extends Error {
  constructor() {
    super("Broadcast recipient lease is no longer current.");
    this.name = "BroadcastLeaseLostError";
  }
}

export const BROADCAST_RECIPIENT_STATUSES = [
  "pending",
  "processing",
  "queued",
  "suppressed",
  "failed",
  "cancelled",
] as const;
export type BroadcastRecipientStatus =
  (typeof BROADCAST_RECIPIENT_STATUSES)[number];

/**
 * What a recipient is before the broadcast has mailed anybody. Deleting somebody who
 * opted out makes them `suppressed` in every planned broadcast, months ahead of it.
 */
export const UNREACHED_RECIPIENT_STATUSES: readonly BroadcastRecipientStatus[] = [
  "pending",
  "suppressed",
];

/**
 * The status to show people. A broadcast that has begun is "scheduled" again
 * whenever it waits, most often for the next minute of the send limit.
 */
export function shownBroadcastStatus(broadcast: {
  progress: { pending: number; suppressed: number; total: number };
  status: BroadcastStatus;
}): BroadcastStatus {
  const { pending, suppressed, total } = broadcast.progress;
  const begun = pending + suppressed < total;
  return begun && broadcast.status === "scheduled" ? "running" : broadcast.status;
}

export type BroadcastValidationIssue = {
  field: string;
  message: string;
};

export type BroadcastErrorCode =
  | "BROADCAST_NOT_FOUND"
  | "IDEMPOTENCY_CONFLICT"
  | "INVALID_TRANSITION"
  | "MEMBERSHIP_REQUIRED"
  | "VALIDATION_ERROR";

export class BroadcastError extends Error {
  constructor(
    readonly code: BroadcastErrorCode,
    readonly issues: BroadcastValidationIssue[] = [],
  ) {
    super(code);
    this.name = "BroadcastError";
  }
}

export type CreateBroadcastInput = {
  audienceId: string;
  from: string;
  name: string;
  scheduledFor: Date | null;
  templateId: string;
};

export type UpdateBroadcastInput = Partial<CreateBroadcastInput> & {
  html?: string | null;
  subject?: string;
};

const CREATE_FIELDS = new Set([
  "audience_id",
  "from",
  "name",
  "scheduled_for",
  "template_id",
]);
const UPDATE_FIELDS = new Set([...CREATE_FIELDS, "html", "subject"]);
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const RFC3339_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?(Z|([+-])(\d{2}):(\d{2}))$/;

export function parseStrictRfc3339(raw: unknown): Date | null {
  if (typeof raw !== "string") return null;
  const match = RFC3339_PATTERN.exec(raw);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  if (
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > 31 ||
    hour > 23 ||
    minute > 59 ||
    second > 59
  ) {
    return null;
  }
  if (match[8] !== "Z") {
    const offHour = Number(match[10]);
    const offMinute = Number(match[11]);
    if (offHour > 23 || offMinute > 59) return null;
  }
  const calendarCheck = new Date(Date.UTC(year, month - 1, day));
  if (
    calendarCheck.getUTCFullYear() !== year ||
    calendarCheck.getUTCMonth() !== month - 1 ||
    calendarCheck.getUTCDate() !== day
  ) {
    return null;
  }
  const parsed = new Date(raw);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }

  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

export function parseCreateBroadcastInput(value: unknown): CreateBroadcastInput {
  if (!isRecord(value)) {
    throw new BroadcastError("VALIDATION_ERROR", [
      { field: "body", message: "Must be a JSON object." },
    ]);
  }

  const issues: BroadcastValidationIssue[] = [];
  const unsupported = Object.keys(value).filter(
    (field) => !CREATE_FIELDS.has(field),
  );

  unsupported.forEach((field) => {
    issues.push({ field, message: "This field is not supported." });
  });

  const rawName = typeof value.name === "string" ? value.name : "";
  const name = rawName.trim();

  if (
    !name ||
    name.length > MAX_BROADCAST_NAME_LENGTH ||
    /[\u0000-\u001f\u007f]/.test(rawName)
  ) {
    issues.push({
      field: "name",
      message: `Enter a name of at most ${MAX_BROADCAST_NAME_LENGTH} characters without control characters.`,
    });
  }

  const rawFrom = typeof value.from === "string" ? value.from : "";
  const from = rawFrom.trim();

  if (
    !from ||
    /[\u0000-\u001f\u007f]/.test(rawFrom) ||
    !normalizeEmailAddress(from)
  ) {
    issues.push({
      field: "from",
      message: "Enter a sender such as Newsroom <news@example.com>.",
    });
  }

  const templateId =
    typeof value.template_id === "string" ? value.template_id.toLowerCase() : "";

  if (!UUID_PATTERN.test(templateId)) {
    issues.push({
      field: "template_id",
      message: "Provide a valid template UUID.",
    });
  }

  const audienceId =
    typeof value.audience_id === "string" ? value.audience_id.toLowerCase() : "";

  if (!UUID_PATTERN.test(audienceId)) {
    issues.push({
      field: "audience_id",
      message: "Provide a valid audience UUID.",
    });
  }

  let scheduledFor: Date | null = null;
  if (Object.hasOwn(value, "scheduled_for")) {
    const parsed = parseStrictRfc3339(value.scheduled_for);
    if (!parsed) {
      issues.push({
        field: "scheduled_for",
        message: "Use an RFC 3339 timestamp with an explicit UTC offset.",
      });
    } else {
      scheduledFor = parsed;
    }
  }

  if (issues.length > 0) {
    throw new BroadcastError("VALIDATION_ERROR", issues.slice(0, 100));
  }

  return { audienceId, from, name, scheduledFor, templateId };
}

export function parseUpdateBroadcastInput(value: unknown): UpdateBroadcastInput {
  if (!isRecord(value)) {
    throw new BroadcastError("VALIDATION_ERROR", [
      { field: "body", message: "Must be a JSON object." },
    ]);
  }

  const issues: BroadcastValidationIssue[] = [];
  const unsupported = Object.keys(value).filter(
    (field) => !UPDATE_FIELDS.has(field),
  );
  unsupported.forEach((field) => {
    issues.push({ field, message: "This field is not supported." });
  });

  const result: UpdateBroadcastInput = {};
  if (Object.hasOwn(value, "name")) {
    const rawName = typeof value.name === "string" ? value.name : "";
    const name = rawName.trim();
    if (
      !name ||
      name.length > MAX_BROADCAST_NAME_LENGTH ||
      /[\u0000-\u001f\u007f]/.test(rawName)
    ) {
      issues.push({
        field: "name",
        message: `Enter a name of at most ${MAX_BROADCAST_NAME_LENGTH} characters without control characters.`,
      });
    } else {
      result.name = name;
    }
  }

  if (Object.hasOwn(value, "from")) {
    const rawFrom = typeof value.from === "string" ? value.from : "";
    const from = rawFrom.trim();
    if (
      !from ||
      /[\u0000-\u001f\u007f]/.test(rawFrom) ||
      !normalizeEmailAddress(from)
    ) {
      issues.push({
        field: "from",
        message: "Enter a sender such as Newsroom <news@example.com>.",
      });
    } else {
      result.from = from;
    }
  }

  if (Object.hasOwn(value, "subject")) {
    const subject = typeof value.subject === "string" ? value.subject : "";
    if (
      !subject.trim() ||
      subject.length > MAX_TEMPLATE_SUBJECT_LENGTH ||
      /[\u0000-\u001f\u007f]/.test(subject)
    ) {
      issues.push({
        field: "subject",
        message: `Enter a single-line subject of at most ${MAX_TEMPLATE_SUBJECT_LENGTH} characters.`,
      });
    } else {
      try {
        previewTemplate(
          { html: null, subject, text: "Broadcast" },
          {},
        );
        result.subject = subject;
      } catch (error) {
        if (error instanceof TemplateError) {
          const subjectIssues = error.issues.filter(
            (issue) => issue.field === "subject" || issue.field === "body",
          );
          if (subjectIssues.length > 0) {
            subjectIssues.forEach((issue) => {
              issues.push({ field: "subject", message: issue.message });
            });
          } else {
            issues.push({
              field: "subject",
              message: "Enter a valid broadcast subject template.",
            });
          }
        } else {
          throw error;
        }
      }
    }
  }

  if (Object.hasOwn(value, "html")) {
    if (value.html === null || value.html === "") {
      result.html = null;
    } else if (typeof value.html !== "string") {
      issues.push({ field: "html", message: "Must be a string or null." });
    } else if (
      value.html.trim().length === 0 ||
      value.html.length > MAX_TEMPLATE_BODY_LENGTH
    ) {
      issues.push({
        field: "html",
        message: "Must be non-empty and no larger than 2 MiB.",
      });
    } else {
      try {
        previewTemplate(
          { html: value.html, subject: result.subject ?? "Broadcast", text: null },
          {},
        );
        result.html = value.html;
      } catch (error) {
        if (error instanceof TemplateError) {
          const htmlIssues = error.issues.filter(
            (issue) => issue.field === "html" || issue.field === "body",
          );
          if (htmlIssues.length > 0) {
            htmlIssues.forEach((issue) => {
              issues.push({ field: "html", message: issue.message });
            });
          } else {
            issues.push({
              field: "html",
              message: "Enter valid email HTML.",
            });
          }
        } else {
          throw error;
        }
      }
    }
  }

  for (const [field, property] of [
    ["template_id", "templateId"],
    ["audience_id", "audienceId"],
  ] as const) {
    if (!Object.hasOwn(value, field)) continue;
    const id = typeof value[field] === "string" ? value[field].toLowerCase() : "";
    if (!UUID_PATTERN.test(id)) {
      issues.push({ field, message: `Provide a valid ${field.replace("_", " ")} UUID.` });
    } else {
      result[property] = id;
    }
  }

  if (Object.hasOwn(value, "scheduled_for")) {
    const parsed = parseStrictRfc3339(value.scheduled_for);
    if (!parsed) {
      issues.push({
        field: "scheduled_for",
        message: "Use an RFC 3339 timestamp with an explicit UTC offset.",
      });
    } else {
      result.scheduledFor = parsed;
    }
  }

  if (issues.length === 0 && Object.keys(result).length === 0) {
    issues.push({ field: "body", message: "Provide at least one broadcast field to update." });
  }

  if (issues.length > 0) {
    throw new BroadcastError("VALIDATION_ERROR", issues.slice(0, 100));
  }

  return result;
}

/** All that a broadcast has to fill in for each recipient. */
const BROADCAST_VARIABLES = ["name", "email", "contact.name", "contact.email", "unsubscribe_url"];

/** Whether two texts are the same, however a form wrote the ends of their lines. */
export function sameLines(one: string | null, other: string | null): boolean {
  const lines = (text: string | null) => text?.replace(/\r\n?/g, "\n");
  return lines(one) === lines(other);
}

/**
 * Refuse a template that wants something no broadcast has. What it requires would
 * fail for every recipient, and what it does not would be blank for everybody,
 * which only a caller who means it should send.
 */
export function requireBroadcastVariables(
  template: {
    html: string | null;
    requiredVariables: readonly string[];
    subject: string;
    text: string | null;
  },
  { refuseBlank = false }: { refuseBlank?: boolean } = {},
): void {
  const missing = templateVariablePaths(template).filter(
    (path) =>
      !BROADCAST_VARIABLES.includes(path) &&
      // The whole contact is not a text, so it fails also when it is optional.
      (refuseBlank || path === "contact" || template.requiredVariables.includes(path)),
  );
  if (missing.length === 0) return;
  throw new BroadcastError("VALIDATION_ERROR", [
    {
      field: "variables",
      message: `Broadcasts cannot fill in ${missing.slice(0, 5).join(", ")}. They have ${BROADCAST_VARIABLES.join(", ")}.`,
    },
  ]);
}
