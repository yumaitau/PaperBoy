import { createHmac, timingSafeEqual } from "node:crypto";
import { asciiLower } from "./ascii";

const SIGNATURE_CONTEXT = "paperboy:open-tracking:v1";
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export type OpenTrackingSettings = {
  enabled: boolean;
  updatedAt: Date;
};

export type OpenTrackingValidationIssue = {
  field: string;
  message: string;
};

export class OpenTrackingConfigurationError extends Error {
  constructor() {
    super("PaperBoy open tracking is unavailable.");
    this.name = "OpenTrackingConfigurationError";
  }
}

export class OpenTrackingSettingsError extends Error {
  constructor(
    readonly code: "MEMBERSHIP_REQUIRED" | "VALIDATION_ERROR",
    readonly issues: OpenTrackingValidationIssue[] = [],
  ) {
    super(code);
    this.name = "OpenTrackingSettingsError";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

export function parseUpdateOpenTrackingInput(value: unknown): {
  enabled: boolean;
} {
  if (!isRecord(value)) {
    throw new OpenTrackingSettingsError("VALIDATION_ERROR", [
      { field: "body", message: "Must be a JSON object." },
    ]);
  }

  const issues: OpenTrackingValidationIssue[] = [];
  for (const field of Object.keys(value)) {
    if (field !== "enabled" && issues.length < 100) {
      issues.push({ field, message: "This field is not supported." });
    }
  }
  if (!Object.hasOwn(value, "enabled")) {
    issues.push({ field: "enabled", message: "Choose true or false." });
  } else if (typeof value.enabled !== "boolean") {
    issues.push({ field: "enabled", message: "Must be true or false." });
  }
  if (issues.length > 0) {
    throw new OpenTrackingSettingsError("VALIDATION_ERROR", issues.slice(0, 100));
  }
  return { enabled: value.enabled as boolean };
}

export function parseOpenTrackingSigningKey(
  raw = process.env.PAPERBOY_OPEN_TRACKING_SIGNING_KEY,
): Buffer {
  if (!raw || raw.length > 64) throw new OpenTrackingConfigurationError();
  const hasStandard = /[+/=]/.test(raw);
  const hasUrlSafe = /[-_]/.test(raw);
  if (hasStandard && hasUrlSafe) {
    throw new OpenTrackingConfigurationError();
  }
  const encoding = hasUrlSafe ? "base64url" : "base64";
  const key = Buffer.from(raw, encoding);
  if (
    key.length !== 32 ||
    (key.toString("base64") !== raw && key.toString("base64url") !== raw)
  ) {
    throw new OpenTrackingConfigurationError();
  }
  return key;
}

export function openTrackingPublicUrl(
  raw = process.env.PAPERBOY_PUBLIC_URL ?? process.env.BETTER_AUTH_URL,
): URL {
  if (!raw || raw !== raw.trim() || /[\u0000-\u001f\u007f]/.test(raw)) {
    throw new OpenTrackingConfigurationError();
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new OpenTrackingConfigurationError();
  }
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(
    url.hostname.toLowerCase(),
  );
  const insecureLoopback =
    url.protocol === "http:" &&
    loopback &&
    process.env.NODE_ENV !== "production";
  if (
    (url.protocol !== "https:" && !insecureLoopback) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new OpenTrackingConfigurationError();
  }
  return url;
}

function requireMessageId(messageId: string): void {
  if (!UUID_PATTERN.test(messageId)) {
    throw new TypeError("A valid message UUID is required.");
  }
}

function signature(messageId: string, key: Buffer): Buffer {
  return createHmac("sha256", key)
    .update(`${SIGNATURE_CONTEXT}.${messageId}`, "utf8")
    .digest();
}

export function createOpenTrackingSignature(input: {
  key?: Buffer;
  messageId: string;
}): string {
  requireMessageId(input.messageId);
  return signature(
    input.messageId,
    input.key ?? parseOpenTrackingSigningKey(),
  ).toString("base64url");
}

export function verifyOpenTrackingSignature(input: {
  key?: Buffer;
  messageId: string;
  signature: string;
}): boolean {
  if (
    typeof input.messageId !== "string" ||
    typeof input.signature !== "string" ||
    !UUID_PATTERN.test(input.messageId) ||
    input.signature.length > 128
  ) {
    return false;
  }
  let actual: Buffer;
  try {
    actual = Buffer.from(input.signature, "base64url");
  } catch {
    return false;
  }
  if (actual.toString("base64url") !== input.signature) return false;
  let key: Buffer;
  try {
    key = input.key ?? parseOpenTrackingSigningKey();
  } catch {
    return false;
  }
  const expected = signature(input.messageId, key);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

export function createOpenTrackingUrl(input: {
  baseUrl?: string;
  key?: Buffer;
  messageId: string;
}): string {
  const baseUrl = openTrackingPublicUrl(input.baseUrl);
  const pixel = new URL(
    `/o/${input.messageId}/${createOpenTrackingSignature(input)}.gif`,
    baseUrl,
  );
  return pixel.toString();
}

function escapeHtmlAttribute(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function isHtmlSpace(code: number): boolean {
  return (
    code === 0x20 ||
    code === 0x09 ||
    code === 0x0a ||
    code === 0x0c ||
    code === 0x0d
  );
}

function isTagDelimiter(html: string, index: number): boolean {
  if (index >= html.length) return true;
  const code = html.charCodeAt(index);
  return isHtmlSpace(code) || code === 0x2f /* / */ || code === 0x3e /* > */;
}

function findTagClose(html: string, start: number): number {
  let quote = 0;
  for (let i = start; i < html.length; i += 1) {
    const code = html.charCodeAt(i);
    if (quote !== 0) {
      if (code === quote) quote = 0;
      continue;
    }
    if (code === 0x22 /* " */ || code === 0x27 /* ' */) {
      quote = code;
    } else if (code === 0x3e /* > */) {
      return i;
    }
  }
  return -1;
}

const OPENING_TAG_START_PATTERN = /<[a-z][a-z0-9:-]*(?=[\s/>])/iy;

function findRawTextEnd(
  html: string,
  lower: string,
  start: number,
  tagName: "script" | "style",
): number {
  const needle = `</${tagName}`;
  let pos = start;
  while (pos < lower.length) {
    const found = lower.indexOf(needle, pos);
    if (found < 0) return html.length;
    const afterName = found + needle.length;
    if (isTagDelimiter(html, afterName)) {
      const close = html.indexOf(">", afterName);
      return close < 0 ? html.length : close + 1;
    }
    pos = afterName;
  }
  return html.length;
}

function findLastBodyCloseIndex(html: string): number {
  const lower = asciiLower(html);
  let lastIndex = -1;
  let i = 0;
  while (i < html.length) {
    const lt = html.indexOf("<", i);
    if (lt < 0) break;

    if (html.startsWith("<!--", lt)) {
      const end = html.indexOf("-->", lt + 4);
      i = end < 0 ? html.length : end + 3;
      continue;
    }

    if (lower.startsWith("<script", lt) && isTagDelimiter(html, lt + 7)) {
      const openEnd = findTagClose(html, lt + 7);
      if (openEnd < 0) break;
      i = findRawTextEnd(html, lower, openEnd + 1, "script");
      continue;
    }

    if (lower.startsWith("<style", lt) && isTagDelimiter(html, lt + 6)) {
      const openEnd = findTagClose(html, lt + 6);
      if (openEnd < 0) break;
      i = findRawTextEnd(html, lower, openEnd + 1, "style");
      continue;
    }

    if (lower.startsWith("</body", lt)) {
      let j = lt + 6;
      while (j < html.length && isHtmlSpace(html.charCodeAt(j))) {
        j += 1;
      }
      if (j < html.length && html.charCodeAt(j) === 0x3e /* > */) {
        lastIndex = lt;
        i = j + 1;
        continue;
      }
    }

    OPENING_TAG_START_PATTERN.lastIndex = lt;
    const otherTag = OPENING_TAG_START_PATTERN.exec(html);
    if (otherTag) {
      const openEnd = findTagClose(html, lt + otherTag[0].length);
      if (openEnd < 0) break;
      i = openEnd + 1;
      continue;
    }

    i = lt + 1;
  }
  return lastIndex;
}

export function appendOpenTrackingPixel(input: {
  html: string;
  url: string;
}): string {
  const pixel = `<img src="${escapeHtmlAttribute(input.url)}" alt="" width="1" height="1" aria-hidden="true" style="display:none!important;width:1px;height:1px;border:0" />`;
  const bodyCloseIndex = findLastBodyCloseIndex(input.html);
  if (bodyCloseIndex < 0) {
    return `${input.html}\n${pixel}`;
  }
  return `${input.html.slice(0, bodyCloseIndex)}${pixel}\n${input.html.slice(bodyCloseIndex)}`;
}
