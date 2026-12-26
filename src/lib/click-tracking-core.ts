import { createHmac } from "node:crypto";
import { decodeHTMLAttribute } from "entities";
import { asciiLower } from "./ascii";
import {
  openTrackingPublicUrl,
  openTrackingSigningKeys,
  parseOpenTrackingSigningKey,
} from "./open-tracking-core";
import { sameSignature } from "./signing-keys";

const SIGNATURE_CONTEXT = "paperboy:click-tracking:v1";
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export type ClickTrackingValidationIssue = {
  field: string;
  message: string;
};

export class ClickTrackingError extends Error {
  constructor(
    readonly code: "MEMBERSHIP_REQUIRED" | "VALIDATION_ERROR" | "NOT_FOUND",
    readonly issues: ClickTrackingValidationIssue[] = [],
  ) {
    super(code);
    this.name = "ClickTrackingError";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

export function parseTrackingSubdomain(value: unknown): string | null {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string" || /[\u0000-\u001f\u007f]/.test(value)) {
    return null;
  }
  const input = value.trim().toLowerCase().replace(/\.$/, "");
  if (input.length === 0 || input.length > 253) return null;
  const labels = input.split(".");
  if (
    labels.length < 2 ||
    /^\d+$/.test(labels[labels.length - 1] ?? "") ||
    labels.some(
      (label) =>
        label.length === 0 ||
        label.length > 63 ||
        !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label),
    )
  ) {
    return null;
  }
  return input;
}

export function parseUpdateDomainClickTrackingInput(value: unknown): {
  enabled: boolean;
  trackingSubdomain: string | null;
} {
  if (!isRecord(value)) {
    throw new ClickTrackingError("VALIDATION_ERROR", [
      { field: "body", message: "Must be a JSON object." },
    ]);
  }
  const issues: ClickTrackingValidationIssue[] = [];
  for (const field of Object.keys(value)) {
    if (field !== "enabled" && field !== "tracking_subdomain" && issues.length < 100) {
      issues.push({ field, message: "This field is not supported." });
    }
  }
  if (!Object.hasOwn(value, "enabled")) {
    issues.push({ field: "enabled", message: "Choose true or false." });
  } else if (typeof value.enabled !== "boolean") {
    issues.push({ field: "enabled", message: "Must be true or false." });
  }
  let trackingSubdomain: string | null = null;
  if (
    value.tracking_subdomain !== undefined &&
    value.tracking_subdomain !== null &&
    value.tracking_subdomain !== ""
  ) {
    if (typeof value.tracking_subdomain !== "string") {
      issues.push({
        field: "tracking_subdomain",
        message: "Use a hostname such as click.example.com.",
      });
    } else {
      const parsed = parseTrackingSubdomain(value.tracking_subdomain);
      if (!parsed) {
        issues.push({
          field: "tracking_subdomain",
          message: "Use a hostname such as click.example.com.",
        });
      } else {
        trackingSubdomain = parsed;
      }
    }
  }
  if (issues.length > 0) {
    throw new ClickTrackingError("VALIDATION_ERROR", issues.slice(0, 100));
  }
  return {
    enabled: value.enabled as boolean,
    trackingSubdomain,
  };
}

function requireMessageId(messageId: string): void {
  if (!UUID_PATTERN.test(messageId)) {
    throw new TypeError("A valid message UUID is required.");
  }
}

function signature(messageId: string, targetUrl: string, key: Buffer): Buffer {
  return createHmac("sha256", key)
    .update(`${SIGNATURE_CONTEXT}.${messageId}.${targetUrl}`, "utf8")
    .digest();
}

export function createClickTrackingSignature(input: {
  key?: Buffer;
  messageId: string;
  targetUrl: string;
}): string {
  requireMessageId(input.messageId);
  return signature(
    input.messageId,
    input.targetUrl,
    input.key ?? parseOpenTrackingSigningKey(),
  ).toString("base64url");
}

export function verifyClickTrackingSignature(input: {
  key?: Buffer;
  messageId: string;
  signature: string;
  targetUrl: string;
}): boolean {
  if (
    typeof input.messageId !== "string" ||
    typeof input.signature !== "string" ||
    typeof input.targetUrl !== "string" ||
    !UUID_PATTERN.test(input.messageId) ||
    input.signature.length > 128 ||
    input.targetUrl.length === 0 ||
    input.targetUrl.length > 2048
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
  let keys: Buffer[];
  try {
    keys = input.key ? [input.key] : openTrackingSigningKeys();
  } catch {
    return false;
  }
  return keys.some((key) =>
    sameSignature(actual, signature(input.messageId, input.targetUrl, key)),
  );
}

export function createClickTrackingUrl(input: {
  baseUrl?: string;
  key?: Buffer;
  messageId: string;
  targetUrl: string;
}): string {
  const baseUrl = openTrackingPublicUrl(input.baseUrl);
  const sig = createClickTrackingSignature(input);
  const url = new URL(`/c/${input.messageId}/${sig}`, baseUrl);
  url.searchParams.set("u", input.targetUrl);
  return url.toString();
}

/**
 * A link that is tracked already, or one to unsubscribe. Leaving is not interest in
 * what was sent, and the link itself would be stored with the click, where whoever
 * may read that could use it.
 */
const OWN_LINK = /\/c\/[0-9a-f-]{36}\/|\/unsubscribe\?token=pbunsub_/i;

export function isTrackableUrl(value: string): boolean {
  if (
    value.length === 0 ||
    value.length > 2048 ||
    value !== value.trim() ||
    /[\u0000-\u001f\u007f]/.test(value) ||
    !/^https?:\/\//i.test(value)
  ) {
    return false;
  }
  try {
    const parsed = new URL(value);
    return (
      (parsed.protocol === "http:" || parsed.protocol === "https:") &&
      Boolean(parsed.hostname) &&
      !parsed.username &&
      !parsed.password
    );
  } catch {
    return false;
  }
}

function escapeHtmlAttribute(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function isAsciiSpace(code: number): boolean {
  return (
    code === 0x20 ||
    code === 0x09 ||
    code === 0x0a ||
    code === 0x0c ||
    code === 0x0d
  );
}

function isTagNameDelimiter(html: string, index: number): boolean {
  if (index >= html.length) return true;
  const code = html.charCodeAt(index);
  return isAsciiSpace(code) || code === 0x2f /* / */ || code === 0x3e /* > */;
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

function skipOpeningTag(html: string, lt: number): number | null {
  OPENING_TAG_START_PATTERN.lastIndex = lt;
  const match = OPENING_TAG_START_PATTERN.exec(html);
  if (!match) return null;
  const close = findTagClose(html, lt + match[0].length);
  return close < 0 ? html.length : close + 1;
}

function findRawTextElementEnd(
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
    if (isTagNameDelimiter(html, afterName)) {
      const close = html.indexOf(">", afterName);
      return close < 0 ? html.length : close + 1;
    }
    pos = afterName;
  }
  return html.length;
}

function rewriteAnchorTagAttributes(
  tagSlice: string,
  rewrite: (targetUrl: string) => string,
): { html: string; rewritten: number } {
  let rewritten = 0;
  let out = "";
  let copied = 0;
  let i = 0;
  const len = tagSlice.length;

  while (i < len) {
    while (i < len && isAsciiSpace(tagSlice.charCodeAt(i))) {
      i += 1;
    }
    if (i >= len) break;
    if (tagSlice.charCodeAt(i) === 0x2f /* / */) {
      i += 1;
      continue;
    }

    const nameStart = i;
    while (i < len) {
      const code = tagSlice.charCodeAt(i);
      if (
        isAsciiSpace(code) ||
        code === 0x3d /* = */ ||
        code === 0x2f /* / */ ||
        code === 0x3e /* > */
      ) {
        break;
      }
      i += 1;
    }
    const nameEnd = i;
    const attrName = tagSlice.slice(nameStart, nameEnd);
    if (nameEnd === nameStart) {
      i += 1;
      continue;
    }

    while (i < len && isAsciiSpace(tagSlice.charCodeAt(i))) {
      i += 1;
    }
    if (i >= len || tagSlice.charCodeAt(i) !== 0x3d /* = */) {
      continue;
    }
    i += 1; // skip '='
    while (i < len && isAsciiSpace(tagSlice.charCodeAt(i))) {
      i += 1;
    }
    if (i >= len) break;

    const quoteCode = tagSlice.charCodeAt(i);
    if (quoteCode === 0x22 /* " */ || quoteCode === 0x27 /* ' */) {
      const valStart = i + 1;
      const closeQuote = tagSlice.indexOf(
        quoteCode === 0x22 ? '"' : "'",
        valStart,
      );
      if (closeQuote < 0) break;
      if (attrName.toLowerCase() === "href") {
        const rawValue = tagSlice.slice(valStart, closeQuote);
        const target = decodeHTMLAttribute(rawValue).trim();
        if (
          isTrackableUrl(target) &&
          !OWN_LINK.test(target)
        ) {
          out += tagSlice.slice(copied, valStart);
          out += escapeHtmlAttribute(rewrite(target));
          copied = closeQuote;
          rewritten += 1;
        }
      }
      i = closeQuote + 1;
    } else {
      while (i < len) {
        const code = tagSlice.charCodeAt(i);
        if (isAsciiSpace(code) || code === 0x3e /* > */) break;
        i += 1;
      }
    }
  }

  if (rewritten === 0) {
    return { html: tagSlice, rewritten: 0 };
  }
  out += tagSlice.slice(copied);
  return { html: out, rewritten };
}

export function rewriteHtmlLinks(input: {
  html: string;
  rewrite: (targetUrl: string) => string;
}): { html: string; rewritten: number } {
  const { html } = input;
  const lower = asciiLower(html);
  let rewritten = 0;
  let out = "";
  let copied = 0;
  let i = 0;

  while (i < html.length) {
    const lt = html.indexOf("<", i);
    if (lt < 0) break;

    if (html.startsWith("<!--", lt)) {
      const end = html.indexOf("-->", lt + 4);
      i = end < 0 ? html.length : end + 3;
      continue;
    }

    if (
      lower.startsWith("<script", lt) &&
      isTagNameDelimiter(html, lt + 7)
    ) {
      const openEnd = findTagClose(html, lt + 7);
      if (openEnd < 0) break;
      i = findRawTextElementEnd(html, lower, openEnd + 1, "script");
      continue;
    }

    if (
      lower.startsWith("<style", lt) &&
      isTagNameDelimiter(html, lt + 6)
    ) {
      const openEnd = findTagClose(html, lt + 6);
      if (openEnd < 0) break;
      i = findRawTextElementEnd(html, lower, openEnd + 1, "style");
      continue;
    }

    let attrStart = -1;
    if (lower.startsWith("<area", lt) && isTagNameDelimiter(html, lt + 5)) {
      attrStart = lt + 5;
    } else if (lower.startsWith("<a", lt) && isTagNameDelimiter(html, lt + 2)) {
      attrStart = lt + 2;
    }

    if (attrStart >= 0) {
      const tagClose = findTagClose(html, attrStart);
      if (tagClose < 0) {
        // Unclosed tag: stop linearly rather than rescanning the remainder.
        break;
      }
      if (tagClose > attrStart) {
        const result = rewriteAnchorTagAttributes(
          html.slice(attrStart, tagClose),
          input.rewrite,
        );
        if (result.rewritten > 0) {
          out += html.slice(copied, attrStart);
          out += result.html;
          copied = tagClose;
          rewritten += result.rewritten;
        }
      }
      i = tagClose + 1;
      continue;
    }

    const nextAfterTag = skipOpeningTag(html, lt);
    if (nextAfterTag !== null) {
      i = nextAfterTag;
      continue;
    }

    i = lt + 1;
  }

  if (rewritten === 0) {
    return { html, rewritten: 0 };
  }
  out += html.slice(copied);
  return { html: out, rewritten };
}

function collectAnchorTagLinks(tagSlice: string, out: Set<string>): void {
  let i = 0;
  const len = tagSlice.length;

  while (i < len) {
    while (i < len && isAsciiSpace(tagSlice.charCodeAt(i))) {
      i += 1;
    }
    if (i >= len) break;
    if (tagSlice.charCodeAt(i) === 0x2f /* / */) {
      i += 1;
      continue;
    }

    const nameStart = i;
    while (i < len) {
      const code = tagSlice.charCodeAt(i);
      if (
        isAsciiSpace(code) ||
        code === 0x3d /* = */ ||
        code === 0x2f /* / */ ||
        code === 0x3e /* > */
      ) {
        break;
      }
      i += 1;
    }
    const nameEnd = i;
    const attrName = tagSlice.slice(nameStart, nameEnd);
    if (nameEnd === nameStart) {
      i += 1;
      continue;
    }

    while (i < len && isAsciiSpace(tagSlice.charCodeAt(i))) {
      i += 1;
    }
    if (i >= len || tagSlice.charCodeAt(i) !== 0x3d /* = */) {
      continue;
    }
    i += 1;
    while (i < len && isAsciiSpace(tagSlice.charCodeAt(i))) {
      i += 1;
    }
    if (i >= len) break;

    const quoteCode = tagSlice.charCodeAt(i);
    if (quoteCode === 0x22 /* " */ || quoteCode === 0x27 /* ' */) {
      const valStart = i + 1;
      const closeQuote = tagSlice.indexOf(
        quoteCode === 0x22 ? '"' : "'",
        valStart,
      );
      if (closeQuote < 0) break;
      if (attrName.toLowerCase() === "href") {
        const target = decodeHTMLAttribute(tagSlice.slice(valStart, closeQuote)).trim();
        if (
          isTrackableUrl(target) &&
          !OWN_LINK.test(target)
        ) {
          out.add(target);
        }
      }
      i = closeQuote + 1;
    } else {
      while (i < len) {
        const code = tagSlice.charCodeAt(i);
        if (isAsciiSpace(code) || code === 0x3e /* > */) break;
        i += 1;
      }
    }
  }
}

/**
 * Extract unique trackable HTTP(S) anchor (`<a>` / `<area>`) `href` targets
 * using the same linear-time comment/script/style-aware scanner as
 * `rewriteHtmlLinks`, avoiding false positives from `<link>`, `data-href`,
 * comments, or raw-text elements.
 */
export function extractHtmlLinks(html: string): string[] {
  const links = new Set<string>();
  const lower = asciiLower(html);
  let i = 0;

  while (i < html.length) {
    const lt = html.indexOf("<", i);
    if (lt < 0) break;

    if (html.startsWith("<!--", lt)) {
      const end = html.indexOf("-->", lt + 4);
      i = end < 0 ? html.length : end + 3;
      continue;
    }

    if (
      lower.startsWith("<script", lt) &&
      isTagNameDelimiter(html, lt + 7)
    ) {
      const openEnd = findTagClose(html, lt + 7);
      if (openEnd < 0) break;
      i = findRawTextElementEnd(html, lower, openEnd + 1, "script");
      continue;
    }

    if (
      lower.startsWith("<style", lt) &&
      isTagNameDelimiter(html, lt + 6)
    ) {
      const openEnd = findTagClose(html, lt + 6);
      if (openEnd < 0) break;
      i = findRawTextElementEnd(html, lower, openEnd + 1, "style");
      continue;
    }

    let attrStart = -1;
    if (lower.startsWith("<area", lt) && isTagNameDelimiter(html, lt + 5)) {
      attrStart = lt + 5;
    } else if (lower.startsWith("<a", lt) && isTagNameDelimiter(html, lt + 2)) {
      attrStart = lt + 2;
    }

    if (attrStart >= 0) {
      const tagClose = findTagClose(html, attrStart);
      if (tagClose < 0) break;
      if (tagClose > attrStart) {
        collectAnchorTagLinks(html.slice(attrStart, tagClose), links);
      }
      i = tagClose + 1;
      continue;
    }

    const nextAfterTag = skipOpeningTag(html, lt);
    if (nextAfterTag !== null) {
      i = nextAfterTag;
      continue;
    }

    i = lt + 1;
  }

  return [...links];
}

export function rewriteHtmlLinksForMessage(input: {
  baseUrl?: string;
  html: string;
  key?: Buffer;
  messageId: string;
}): { html: string; rewritten: number } {
  return rewriteHtmlLinks({
    html: input.html,
    rewrite: (targetUrl) =>
      createClickTrackingUrl({
        baseUrl: input.baseUrl,
        key: input.key,
        messageId: input.messageId,
        targetUrl,
      }),
  });
}
