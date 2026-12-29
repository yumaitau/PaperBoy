import { createHmac } from "node:crypto";
import { escapeHtmlAttribute, forEachTag } from "./html-tags";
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
  enabled?: boolean;
  /** Null goes back to PaperBoy's own address. */
  trackingSubdomain?: string | null;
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
  if (value.enabled === undefined && value.tracking_subdomain === undefined) {
    issues.push({ field: "body", message: "Provide enabled or tracking_subdomain to update." });
  } else if (value.enabled !== undefined && typeof value.enabled !== "boolean") {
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
    ...(value.enabled === undefined ? {} : { enabled: value.enabled as boolean }),
    ...(value.tracking_subdomain === undefined ? {} : { trackingSubdomain }),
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

/** The links a reader can follow, `<a>` and `<area>`, with their targets as a browser reads them. */
function forEachLink(html: string, visit: (target: string, start: number, end: number) => void): void {
  forEachTag(html, {
    start: ({ attrs, location, tagName }) => {
      if (tagName !== "a" && tagName !== "area") return;
      const place = location.attrs?.href;
      const target = attrs.find(({ name }) => name === "href")?.value.trim();
      if (!place || !target || !isTrackableUrl(target) || OWN_LINK.test(target)) return;
      visit(target, place.startOffset, place.endOffset);
    },
  });
}

/** Sends links through `rewrite` and leaves everything else in the HTML as it was. */
export function rewriteHtmlLinks(input: {
  html: string;
  rewrite: (targetUrl: string) => string;
}): { html: string; rewritten: number } {
  const { html } = input;
  let rewritten = 0;
  let out = "";
  let copied = 0;
  forEachLink(html, (target, start, end) => {
    const [name] = /^[^=]*=\s*/.exec(html.slice(start, end))!;
    const quote = html[start + name.length] === "'" ? "'" : '"';
    out += `${html.slice(copied, start)}${name}${quote}${escapeHtmlAttribute(input.rewrite(target))}${quote}`;
    copied = end;
    rewritten += 1;
  });
  return { html: out + html.slice(copied), rewritten };
}

/** The different targets that `rewriteHtmlLinks` would rewrite. */
export function extractHtmlLinks(html: string): string[] {
  const links = new Set<string>();
  forEachLink(html, (target) => links.add(target));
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
