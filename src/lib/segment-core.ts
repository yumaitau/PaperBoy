import { normalizeEmailAddress } from "@/lib/email-core";
import { MAX_CONTACT_CSV_BYTES, parseContactCsv } from "@/lib/audience-core";

export { MAX_CONTACT_CSV_BYTES, parseContactCsv };

export const MAX_SEGMENT_NAME_LENGTH = 120;
export const MAX_TOPIC_NAME_LENGTH = 50;
export const MAX_TOPIC_DESCRIPTION_LENGTH = 200;
export const MAX_CONTACT_PROPERTY_KEY_LENGTH = 50;
export const MAX_CONTACT_PROPERTY_FALLBACK_LENGTH = 1000;
export const MAX_CONTACT_PROPERTY_STRING_LENGTH = 4000;
export const MAX_CONTACT_PROPERTY_COUNT = 100;
export const MAX_CONTACT_SEGMENT_REFS = 200;
export const MAX_CONTACT_TOPIC_REFS = 200;

export type SegmentValidationIssue = {
  field: string;
  message: string;
};

export type SegmentErrorCode =
  | "CONTACT_EXISTS"
  | "CONTACT_IMPORT_NOT_FOUND"
  | "CONTACT_NOT_FOUND"
  | "CONTACT_PROPERTY_EXISTS"
  | "CONTACT_PROPERTY_NOT_FOUND"
  | "CSV_TOO_LARGE"
  | "MEMBERSHIP_REQUIRED"
  | "SEGMENT_EXISTS"
  | "SEGMENT_NOT_FOUND"
  | "TOPIC_EXISTS"
  | "TOPIC_NOT_FOUND"
  | "VALIDATION_ERROR";

export class SegmentError extends Error {
  constructor(
    readonly code: SegmentErrorCode,
    readonly issues: SegmentValidationIssue[] = [],
  ) {
    super(code);
    this.name = "SegmentError";
  }
}

export type SegmentRecord = {
  contactCount: number;
  createdAt: Date;
  id: string;
  name: string;
  updatedAt: Date;
};

export type TopicRecord = {
  createdAt: Date;
  defaultSubscription: "opt_in" | "opt_out";
  description: string | null;
  id: string;
  name: string;
  updatedAt: Date;
  visibility: "public" | "private";
};

export type ContactPropertyRecord = {
  createdAt: Date;
  fallbackValue: string | null;
  id: string;
  key: string;
  type: "string" | "number";
  updatedAt: Date;
};

export type SegmentContactRecord = {
  audienceId: string | null;
  createdAt: Date;
  email: string;
  firstName: string | null;
  id: string;
  lastName: string | null;
  name: string | null;
  properties: Record<string, string | number | boolean>;
  segments: { id: string; name: string }[];
  topics: { id: string; name: string; subscription: "opt_in" | "opt_out" }[];
  unsubscribedAt: Date | null;
  updatedAt: Date;
};

export type ContactImportRecord = {
  createdAt: Date;
  createdRows: number;
  error: string | null;
  fileName: string | null;
  id: string;
  skippedRows: number;
  status: "queued" | "in_progress" | "completed" | "failed";
  totalRows: number;
  updatedAt: Date;
  updatedRows: number;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function unsupportedFields(
  value: Record<string, unknown>,
  allowed: ReadonlySet<string>,
): SegmentValidationIssue[] {
  return Object.keys(value)
    .filter((field) => !allowed.has(field))
    .slice(0, 100)
    .map((field) => ({ field, message: "This field is not supported." }));
}

function cleanName(value: unknown, maxLength: number): string | null {
  if (typeof value !== "string" || /[\u0000-\u001f\u007f]/.test(value)) {
    return null;
  }
  const name = value.trim();
  return name.length > 0 && name.length <= maxLength ? name : null;
}

function invalid(
  field: string,
  message: string,
): SegmentValidationIssue {
  return { field, message };
}

export function parseCreateSegmentInput(value: unknown): { name: string } {
  if (!isRecord(value)) {
    throw new SegmentError("VALIDATION_ERROR", [
      invalid("body", "Must be a JSON object."),
    ]);
  }

  const issues = unsupportedFields(value, new Set(["name"]));
  const name = cleanName(value.name, MAX_SEGMENT_NAME_LENGTH);
  if (!name) {
    issues.push(
      invalid(
        "name",
        `Enter a name of at most ${MAX_SEGMENT_NAME_LENGTH} characters without control characters.`,
      ),
    );
  }
  if (issues.length > 0 || !name) {
    throw new SegmentError("VALIDATION_ERROR", issues.slice(0, 100));
  }
  return { name };
}

export const parseUpdateSegmentInput = parseCreateSegmentInput;

const TOPIC_SUBSCRIPTIONS = ["opt_in", "opt_out"] as const;
const TOPIC_VISIBILITIES = ["public", "private"] as const;

function parseTopicSubscription(value: unknown): "opt_in" | "opt_out" | null {
  return value === "opt_in" || value === "opt_out" ? value : null;
}

function parseTopicVisibility(value: unknown): "public" | "private" | null {
  return value === "public" || value === "private" ? value : null;
}

export function parseCreateTopicInput(value: unknown): {
  defaultSubscription: "opt_in" | "opt_out";
  description: string | null;
  name: string;
  visibility: "public" | "private";
} {
  if (!isRecord(value)) {
    throw new SegmentError("VALIDATION_ERROR", [
      invalid("body", "Must be a JSON object."),
    ]);
  }

  const issues = unsupportedFields(
    value,
    new Set(["default_subscription", "description", "name", "visibility"]),
  );
  const name = cleanName(value.name, MAX_TOPIC_NAME_LENGTH);
  const subscription = parseTopicSubscription(value.default_subscription);
  const visibility =
    value.visibility === undefined
      ? "private"
      : parseTopicVisibility(value.visibility);
  const description =
    value.description === undefined || value.description === null
      ? null
      : cleanName(value.description, MAX_TOPIC_DESCRIPTION_LENGTH);

  if (!name) {
    issues.push(
      invalid(
        "name",
        `Enter a name of at most ${MAX_TOPIC_NAME_LENGTH} characters without control characters.`,
      ),
    );
  }
  if (!subscription) {
    issues.push(
      invalid("default_subscription", "Must be opt_in or opt_out."),
    );
  }
  if (!visibility) {
    issues.push(invalid("visibility", "Must be public or private."));
  }
  if (
    value.description !== undefined &&
    value.description !== null &&
    description === null
  ) {
    issues.push(
      invalid(
        "description",
        `Must be at most ${MAX_TOPIC_DESCRIPTION_LENGTH} characters without control characters.`,
      ),
    );
  }
  if (
    issues.length > 0 ||
    !name ||
    !subscription ||
    !visibility ||
    description === undefined
  ) {
    throw new SegmentError("VALIDATION_ERROR", issues.slice(0, 100));
  }
  return { defaultSubscription: subscription, description, name, visibility };
}

export function parseUpdateTopicInput(value: unknown): {
  description?: string | null;
  name?: string;
  visibility?: "public" | "private";
} {
  if (!isRecord(value)) {
    throw new SegmentError("VALIDATION_ERROR", [
      invalid("body", "Must be a JSON object."),
    ]);
  }

  const issues = unsupportedFields(
    value,
    new Set(["description", "name", "visibility"]),
  );
  const result: {
    description?: string | null;
    name?: string;
    visibility?: "public" | "private";
  } = {};

  if (Object.hasOwn(value, "name")) {
    const name = cleanName(value.name, MAX_TOPIC_NAME_LENGTH);
    if (name) result.name = name;
    else {
      issues.push(
        invalid(
          "name",
          `Enter a name of at most ${MAX_TOPIC_NAME_LENGTH} characters without control characters.`,
        ),
      );
    }
  }

  if (Object.hasOwn(value, "description")) {
    if (value.description === null || value.description === "") {
      result.description = null;
    } else {
      const description = cleanName(
        value.description,
        MAX_TOPIC_DESCRIPTION_LENGTH,
      );
      if (description !== null) result.description = description;
      else {
        issues.push(
          invalid(
            "description",
            `Must be at most ${MAX_TOPIC_DESCRIPTION_LENGTH} characters without control characters.`,
          ),
        );
      }
    }
  }

  if (Object.hasOwn(value, "visibility")) {
    const visibility = parseTopicVisibility(value.visibility);
    if (visibility) result.visibility = visibility;
    else issues.push(invalid("visibility", "Must be public or private."));
  }

  if (
    issues.length === 0 &&
    result.name === undefined &&
    result.description === undefined &&
    result.visibility === undefined
  ) {
    issues.push({
      field: "body",
      message: "Provide name, description, or visibility to update.",
    });
  }
  if (issues.length > 0) throw new SegmentError("VALIDATION_ERROR", issues.slice(0, 100));
  return result;
}

const PROPERTY_KEY_PATTERN = /^[A-Za-z0-9_]{1,50}$/;
const RESERVED_PROPERTY_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function isValidPropertyKey(value: unknown): value is string {
  return (
    typeof value === "string" &&
    PROPERTY_KEY_PATTERN.test(value) &&
    !RESERVED_PROPERTY_KEYS.has(value)
  );
}

export function parseCreateContactPropertyInput(value: unknown): {
  fallbackValue: string | null;
  key: string;
  type: "string" | "number";
} {
  if (!isRecord(value)) {
    throw new SegmentError("VALIDATION_ERROR", [
      invalid("body", "Must be a JSON object."),
    ]);
  }

  const issues = unsupportedFields(
    value,
    new Set(["fallback_value", "key", "type"]),
  );
  const key = isValidPropertyKey(value.key) ? value.key : null;
  const type = value.type === "string" || value.type === "number" ? value.type : null;
  let fallbackValue: string | null = null;

  if (!key) {
    issues.push(
      invalid(
        "key",
        "Use up to 50 letters, numbers, and underscores.",
      ),
    );
  }
  if (!type) {
    issues.push(invalid("type", "Must be string or number."));
  }
  if (value.fallback_value !== undefined && value.fallback_value !== null) {
    if (type === "string" && typeof value.fallback_value === "string") {
      if (
        value.fallback_value.length <= MAX_CONTACT_PROPERTY_FALLBACK_LENGTH &&
        !/[\u0000-\u001f\u007f]/.test(value.fallback_value)
      ) {
        fallbackValue = value.fallback_value;
      } else {
        issues.push(
          invalid(
            "fallback_value",
            `Must be at most ${MAX_CONTACT_PROPERTY_FALLBACK_LENGTH} characters without control characters.`,
          ),
        );
      }
    } else if (
      type === "number" &&
      typeof value.fallback_value === "number" &&
      Number.isFinite(value.fallback_value)
    ) {
      fallbackValue = String(value.fallback_value);
    } else {
      issues.push(
        invalid("fallback_value", "Must match the property type."),
      );
    }
  }
  if (issues.length > 0 || !key || !type) {
    throw new SegmentError("VALIDATION_ERROR", issues.slice(0, 100));
  }
  return { fallbackValue, key, type };
}

export function parseUpdateContactPropertyInput(
  value: unknown,
  expectedType?: "string" | "number",
): {
  fallbackValue: string | null;
} {
  if (!isRecord(value)) {
    throw new SegmentError("VALIDATION_ERROR", [
      invalid("body", "Must be a JSON object."),
    ]);
  }

  const issues = unsupportedFields(value, new Set(["fallback_value"]));

  if (issues.length === 0 && !Object.hasOwn(value, "fallback_value")) {
    issues.push(
      invalid("body", "Provide fallback_value to update."),
    );
  }

  let fallbackValue: string | null | undefined;
  let fallbackIssue: string | null = null;
  if (
    value.fallback_value === null ||
    value.fallback_value === undefined ||
    value.fallback_value === ""
  ) {
    fallbackValue = null;
  } else if (
    typeof value.fallback_value === "string" &&
    (expectedType === undefined || expectedType === "string")
  ) {
    if (
      value.fallback_value.length <= MAX_CONTACT_PROPERTY_FALLBACK_LENGTH &&
      !/[\u0000-\u001f\u007f]/.test(value.fallback_value)
    ) {
      fallbackValue = value.fallback_value;
    } else {
      fallbackIssue = `Must be at most ${MAX_CONTACT_PROPERTY_FALLBACK_LENGTH} characters without control characters.`;
    }
  } else if (
    typeof value.fallback_value === "number" &&
    Number.isFinite(value.fallback_value) &&
    (expectedType === undefined || expectedType === "number")
  ) {
    fallbackValue = String(value.fallback_value);
  }

  if (fallbackValue === undefined) {
    issues.push(
      invalid(
        "fallback_value",
        fallbackIssue ??
          (expectedType
            ? `Must be a ${expectedType} or null.`
            : "Must be a finite number, a string, or null."),
      ),
    );
  }
  if (issues.length > 0 || fallbackValue === undefined) {
    throw new SegmentError("VALIDATION_ERROR", issues.slice(0, 100));
  }
  return { fallbackValue };
}

export function contactEmail(value: unknown): string | null {
  if (typeof value !== "string" || /[<>\u0000-\u001f\u007f]/.test(value)) {
    return null;
  }
  return normalizeEmailAddress(value.trim());
}

function personName(
  value: unknown,
): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null || value === "") return null;
  if (typeof value !== "string" || /[\u0000-\u001f\u007f]/.test(value)) {
    return undefined;
  }
  const name = value.trim();
  if (!name) return null;
  return name.length <= 200 ? name : undefined;
}

export function parseContactProperties(
  value: unknown,
): Record<string, string | number | boolean> | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) return undefined;

  const entries = Object.entries(value);
  if (entries.length > MAX_CONTACT_PROPERTY_COUNT) return undefined;

  const result: Record<string, string | number | boolean> = {};
  for (const [key, entry] of entries) {
    if (!isValidPropertyKey(key)) return undefined;
    if (
      (typeof entry !== "string" &&
        typeof entry !== "number" &&
        typeof entry !== "boolean") ||
      (typeof entry === "number" && !Number.isFinite(entry)) ||
      (typeof entry === "string" &&
        (entry.length > MAX_CONTACT_PROPERTY_STRING_LENGTH ||
          entry.includes("\u0000")))
    ) {
      return undefined;
    }
    result[key] = entry;
  }
  return result;
}

function parseSegmentRef(
  value: unknown,
): { id: string } | null {
  if (
    !isRecord(value) ||
    typeof value.id !== "string" ||
    Object.keys(value).some((field) => field !== "id")
  ) {
    return null;
  }
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
    value.id,
  )
    ? { id: value.id.toLowerCase() }
    : null;
}

function parseTopicRef(
  value: unknown,
): { id: string; subscription: "opt_in" | "opt_out" } | null {
  if (
    !isRecord(value) ||
    typeof value.id !== "string" ||
    Object.keys(value).some((field) => field !== "id" && field !== "subscription")
  ) {
    return null;
  }
  const subscription = parseTopicSubscription(value.subscription);
  if (
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
      value.id,
    ) ||
    !subscription
  ) {
    return null;
  }
  return { id: value.id.toLowerCase(), subscription };
}

export function parseTopLevelCreateContactInput(value: unknown): {
  email: string;
  firstName: string | null;
  lastName: string | null;
  properties: Record<string, string | number | boolean>;
  segments: { id: string }[];
  topics: { id: string; subscription: "opt_in" | "opt_out" }[];
  unsubscribed: boolean;
} {
  if (!isRecord(value)) {
    throw new SegmentError("VALIDATION_ERROR", [
      invalid("body", "Must be a JSON object."),
    ]);
  }

  const issues = unsupportedFields(
    value,
    new Set([
      "email",
      "first_name",
      "last_name",
      "properties",
      "segments",
      "topics",
      "unsubscribed",
    ]),
  );
  const email = contactEmail(value.email);
  const firstName = personName(value.first_name ?? null);
  const lastName = personName(value.last_name ?? null);
  const properties = parseContactProperties(value.properties ?? {});
  const unsubscribed =
    value.unsubscribed === undefined ? false : value.unsubscribed === true;

  if (!email) {
    issues.push(invalid("email", "Must be one plain email address."));
  }
  if (firstName === undefined) {
    issues.push(invalid("first_name", "Must be at most 200 characters."));
  }
  if (lastName === undefined) {
    issues.push(invalid("last_name", "Must be at most 200 characters."));
  }
  if (properties === undefined) {
    issues.push(
      invalid(
        "properties",
        "Use an object of up to 100 string, number, or boolean values keyed by letters, numbers, and underscores.",
      ),
    );
  }
  if (
    value.unsubscribed !== undefined &&
    value.unsubscribed !== true &&
    value.unsubscribed !== false
  ) {
    issues.push(invalid("unsubscribed", "Must be true or false."));
  }

  let segments: { id: string }[] = [];
  if (value.segments !== undefined) {
    if (!Array.isArray(value.segments)) {
      issues.push(invalid("segments", "Must be an array of segment IDs."));
    } else if (value.segments.length > MAX_CONTACT_SEGMENT_REFS) {
      issues.push(
        invalid(
          "segments",
          `Provide at most ${MAX_CONTACT_SEGMENT_REFS} segments.`,
        ),
      );
    } else {
      const parsed = value.segments.map(parseSegmentRef);
      if (parsed.some((entry) => !entry)) {
        issues.push(invalid("segments", "Each entry needs a valid segment ID."));
      } else {
        segments = parsed as { id: string }[];
      }
    }
  }

  let topics: { id: string; subscription: "opt_in" | "opt_out" }[] = [];
  if (value.topics !== undefined) {
    if (!Array.isArray(value.topics)) {
      issues.push(invalid("topics", "Must be an array of topic subscriptions."));
    } else if (value.topics.length > MAX_CONTACT_TOPIC_REFS) {
      issues.push(
        invalid("topics", `Provide at most ${MAX_CONTACT_TOPIC_REFS} topics.`),
      );
    } else {
      const parsed = value.topics.map(parseTopicRef);
      if (parsed.some((entry) => !entry)) {
        issues.push(
          invalid(
            "topics",
            "Each entry needs a valid topic ID and an opt_in or opt_out subscription.",
          ),
        );
      } else {
        topics = parsed as { id: string; subscription: "opt_in" | "opt_out" }[];
      }
    }
  }

  if (
    issues.length > 0 ||
    !email ||
    firstName === undefined ||
    lastName === undefined ||
    properties === undefined
  ) {
    throw new SegmentError("VALIDATION_ERROR", issues.slice(0, 100));
  }
  return {
    email,
    firstName,
    lastName,
    properties,
    segments,
    topics,
    unsubscribed,
  };
}

export function parseTopLevelUpdateContactInput(value: unknown): {
  email?: string;
  firstName?: string | null;
  lastName?: string | null;
  properties?: Record<string, string | number | boolean>;
  unsubscribed?: boolean;
} {
  if (!isRecord(value)) {
    throw new SegmentError("VALIDATION_ERROR", [
      invalid("body", "Must be a JSON object."),
    ]);
  }

  const issues = unsupportedFields(
    value,
    new Set(["email", "first_name", "last_name", "properties", "unsubscribed"]),
  );
  const result: {
    email?: string;
    firstName?: string | null;
    lastName?: string | null;
    properties?: Record<string, string | number | boolean>;
    unsubscribed?: boolean;
  } = {};

  if (Object.hasOwn(value, "email")) {
    const email = contactEmail(value.email);
    if (email) result.email = email;
    else issues.push(invalid("email", "Must be one plain email address."));
  }
  if (Object.hasOwn(value, "first_name")) {
    const firstName = personName(value.first_name);
    if (firstName !== undefined) result.firstName = firstName;
    else issues.push(invalid("first_name", "Must be at most 200 characters."));
  }
  if (Object.hasOwn(value, "last_name")) {
    const lastName = personName(value.last_name);
    if (lastName !== undefined) result.lastName = lastName;
    else issues.push(invalid("last_name", "Must be at most 200 characters."));
  }
  if (Object.hasOwn(value, "properties")) {
    const properties = parseContactProperties(value.properties);
    if (properties !== undefined) result.properties = properties;
    else {
      issues.push(
        invalid(
          "properties",
          "Use an object of up to 100 string, number, or boolean values.",
        ),
      );
    }
  }
  if (Object.hasOwn(value, "unsubscribed")) {
    if (value.unsubscribed === true || value.unsubscribed === false) {
      result.unsubscribed = value.unsubscribed;
    } else {
      issues.push(invalid("unsubscribed", "Must be true or false."));
    }
  }

  if (issues.length === 0 && Object.keys(result).length === 0) {
    issues.push({
      field: "body",
      message: "Provide email, a name, properties, or unsubscribed to update.",
    });
  }
  if (issues.length > 0) throw new SegmentError("VALIDATION_ERROR", issues.slice(0, 100));
  return result;
}

const MAX_COLUMN_MAP_JSON_BYTES = 16 * 1024;
const MAX_CONTACT_REFS_JSON_BYTES = 64 * 1024;

export function parseColumnMap(value: unknown): Record<string, string> | null {
  if (value === undefined || value === null) return {};
  let parsed: unknown = value;
  if (typeof value === "string") {
    if (Buffer.byteLength(value, "utf8") > MAX_COLUMN_MAP_JSON_BYTES) {
      return null;
    }
    try {
      parsed = JSON.parse(value);
    } catch {
      return null;
    }
  }
  if (!isRecord(parsed)) return null;

  const map: Record<string, string> = {};
  for (const [field, column] of Object.entries(parsed)) {
    if (
      !["email", "first_name", "last_name", "unsubscribed"].includes(field) ||
      typeof column !== "string" ||
      /[\u0000-\u001f\u007f]/.test(column) ||
      !column.trim() ||
      column.trim().length > 200
    ) {
      return null;
    }
    map[field] = column.trim();
  }
  if (!map["email"]) return null;
  return map;
}

export function parseContactImportInput(value: unknown): {
  columnMap: Record<string, string>;
  csv: string;
  fileName: string | null;
  onConflict: "skip" | "upsert";
  segments: { id: string }[];
  topics: { id: string; subscription: "opt_in" | "opt_out" }[];
} {
  if (!isRecord(value)) {
    throw new SegmentError("VALIDATION_ERROR", [
      invalid("body", "Must be a JSON object."),
    ]);
  }

  const issues = unsupportedFields(
    value,
    new Set([
      "column_map",
      "csv",
      "file",
      "file_name",
      "on_conflict",
      "segments",
      "topics",
    ]),
  );

  const csv =
    typeof value.csv === "string"
      ? value.csv
      : typeof value.file === "string"
        ? value.file
        : null;
  if (!csv) {
    issues.push(invalid("csv", "Provide CSV text to import."));
  } else if (Buffer.byteLength(csv, "utf8") > MAX_CONTACT_CSV_BYTES) {
    throw new SegmentError("CSV_TOO_LARGE");
  }

  const columnMap = parseColumnMap(value.column_map);
  if (columnMap === null) {
    issues.push(
      invalid(
        "column_map",
        "Map email, first_name, last_name, and unsubscribed to CSV column names.",
      ),
    );
  }

  const onConflict =
    value.on_conflict === undefined || value.on_conflict === null
      ? "skip"
      : value.on_conflict;
  if (onConflict !== "skip" && onConflict !== "upsert") {
    issues.push(invalid("on_conflict", "Must be skip or upsert."));
  }

  let segments: { id: string }[] = [];
  if (value.segments !== undefined && value.segments !== null) {
    let parsed: unknown = value.segments;
    if (typeof parsed === "string") {
      if (Buffer.byteLength(parsed, "utf8") > MAX_CONTACT_REFS_JSON_BYTES) {
        parsed = null;
      } else {
        try {
          parsed = JSON.parse(parsed);
        } catch {
          parsed = null;
        }
      }
    }
    if (Array.isArray(parsed) && parsed.length > MAX_CONTACT_SEGMENT_REFS) {
      issues.push(
        invalid(
          "segments",
          `Provide at most ${MAX_CONTACT_SEGMENT_REFS} segments.`,
        ),
      );
    } else {
      const mapped = Array.isArray(parsed) ? parsed.map(parseSegmentRef) : null;
      if (!mapped || mapped.some((entry) => !entry)) {
        issues.push(invalid("segments", "Each entry needs a valid segment ID."));
      } else {
        segments = mapped as { id: string }[];
      }
    }
  }

  let topics: { id: string; subscription: "opt_in" | "opt_out" }[] = [];
  if (value.topics !== undefined && value.topics !== null) {
    let parsed: unknown = value.topics;
    if (typeof parsed === "string") {
      if (Buffer.byteLength(parsed, "utf8") > MAX_CONTACT_REFS_JSON_BYTES) {
        parsed = null;
      } else {
        try {
          parsed = JSON.parse(parsed);
        } catch {
          parsed = null;
        }
      }
    }
    if (Array.isArray(parsed) && parsed.length > MAX_CONTACT_TOPIC_REFS) {
      issues.push(
        invalid("topics", `Provide at most ${MAX_CONTACT_TOPIC_REFS} topics.`),
      );
    } else {
      const mapped = Array.isArray(parsed) ? parsed.map(parseTopicRef) : null;
      if (!mapped || mapped.some((entry) => !entry)) {
        issues.push(
          invalid(
            "topics",
            "Each entry needs a valid topic ID and an opt_in or opt_out subscription.",
          ),
        );
      } else {
        topics = mapped as {
          id: string;
          subscription: "opt_in" | "opt_out";
        }[];
      }
    }
  }

  let fileName: string | null = null;
  if (value.file_name !== undefined && value.file_name !== null) {
    if (typeof value.file_name !== "string") {
      issues.push(invalid("file_name", "Must be a string."));
    } else if (value.file_name.length > 1024) {
      issues.push(
        invalid("file_name", "File name must be at most 1,024 characters."),
      );
    } else {
      const cleaned = value.file_name
        .toWellFormed()
        .replace(/[\u0000-\u001f\u007f]+/g, " ")
        .trim();
      if (cleaned) {
        let bounded = cleaned.slice(0, 254);
        if (/[\ud800-\udbff]$/.test(bounded)) {
          bounded = bounded.slice(0, -1);
        }
        fileName = bounded.trimEnd() || null;
      }
    }
  }

  if (issues.length > 0 || !csv || !columnMap || !onConflict) {
    throw new SegmentError("VALIDATION_ERROR", issues.slice(0, 100));
  }
  return {
    columnMap,
    csv,
    fileName,
    onConflict: onConflict as "skip" | "upsert",
    segments,
    topics,
  };
}
