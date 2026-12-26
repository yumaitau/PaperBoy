import { createHmac, timingSafeEqual } from "node:crypto";

const TOKEN_PREFIX = "pbunsub_v1";
const TOKEN_CONTEXT = "paperboy:unsubscribe:v1";
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export class UnsubscribeConfigurationError extends Error {
  constructor() {
    super("PaperBoy unsubscribe signing is unavailable.");
    this.name = "UnsubscribeConfigurationError";
  }
}

export function parseUnsubscribeSigningKey(
  raw = process.env.PAPERBOY_UNSUBSCRIBE_SIGNING_KEY,
): Buffer {
  if (!raw || raw.length > 64) throw new UnsubscribeConfigurationError();
  if (/^[A-Za-z0-9+/]+={0,2}$/.test(raw)) {
    const key = Buffer.from(raw, "base64");
    if (key.length === 32 && key.toString("base64") === raw) {
      return key;
    }
  }
  if (/^[A-Za-z0-9_-]+$/.test(raw)) {
    const key = Buffer.from(raw, "base64url");
    if (key.length === 32 && key.toString("base64url") === raw) {
      return key;
    }
  }
  throw new UnsubscribeConfigurationError();
}

function signature(payload: string, key: Buffer): Buffer {
  return createHmac("sha256", key)
    .update(`${TOKEN_CONTEXT}.${payload}`, "utf8")
    .digest();
}

export function createUnsubscribeToken(input: {
  contactId: string;
  key?: Buffer;
}): string {
  if (!UUID_PATTERN.test(input.contactId)) {
    throw new TypeError("A valid contact UUID is required.");
  }
  const payload = Buffer.from(
    JSON.stringify({ contact_id: input.contactId, v: 1 }),
    "utf8",
  ).toString("base64url");
  return `${TOKEN_PREFIX}.${payload}.${signature(
    payload,
    input.key ?? parseUnsubscribeSigningKey(),
  ).toString("base64url")}`;
}

export function verifyUnsubscribeToken(input: {
  key?: Buffer;
  token: string;
}): string | null {
  if (typeof input.token !== "string" || input.token.length > 512) return null;
  const parts = input.token.split(".");
  if (parts.length !== 3) return null;
  const [prefix, payload, encodedSignature] = parts;
  if (
    prefix !== TOKEN_PREFIX ||
    !payload ||
    !encodedSignature ||
    !/^[A-Za-z0-9_-]+$/.test(payload) ||
    !/^[A-Za-z0-9_-]+$/.test(encodedSignature)
  ) {
    return null;
  }

  let actual: Buffer;
  try {
    actual = Buffer.from(encodedSignature, "base64url");
  } catch {
    return null;
  }
  if (actual.toString("base64url") !== encodedSignature) return null;
  const expected = signature(payload, input.key ?? parseUnsubscribeSigningKey());
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
    return null;
  }

  try {
    const payloadBytes = Buffer.from(payload, "base64url");
    if (payloadBytes.toString("base64url") !== payload) return null;
    const decoded = JSON.parse(payloadBytes.toString("utf8"));
    return decoded?.v === 1 &&
      typeof decoded.contact_id === "string" &&
      UUID_PATTERN.test(decoded.contact_id)
      ? decoded.contact_id
      : null;
  } catch {
    return null;
  }
}

export function createUnsubscribeUrl(input: {
  baseUrl?: string;
  contactId: string;
  key?: Buffer;
}): string {
  const baseUrl =
    input.baseUrl ?? process.env.PAPERBOY_PUBLIC_URL ?? process.env.BETTER_AUTH_URL;
  if (
    !baseUrl ||
    baseUrl !== baseUrl.trim() ||
    /[\u0000-\u001f\u007f]/.test(baseUrl)
  ) {
    throw new UnsubscribeConfigurationError();
  }
  let parsedBase: URL;
  let url: URL;
  try {
    parsedBase = new URL(baseUrl);
    url = new URL("/unsubscribe", parsedBase);
  } catch {
    throw new UnsubscribeConfigurationError();
  }
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(
    parsedBase.hostname.toLowerCase(),
  );
  const insecureLoopback =
    parsedBase.protocol === "http:" &&
    loopback &&
    process.env.NODE_ENV !== "production";
  if (
    (parsedBase.protocol !== "https:" && !insecureLoopback) ||
    parsedBase.username ||
    parsedBase.password ||
    parsedBase.search ||
    parsedBase.hash
  ) {
    throw new UnsubscribeConfigurationError();
  }
  url.searchParams.set(
    "token",
    createUnsubscribeToken({ contactId: input.contactId, key: input.key }),
  );
  return url.toString();
}

/**
 * One-click unsubscribe headers (RFC 8058) for a recipient's signed link.
 * Gmail, Yahoo, and Outlook require them from bulk senders. The header must be
 * HTTPS, so local runs over plain HTTP go without.
 */
export function oneClickUnsubscribeHeaders(
  unsubscribeUrl: unknown,
): Record<string, string> | undefined {
  if (typeof unsubscribeUrl !== "string" || !URL.canParse(unsubscribeUrl)) return undefined;
  const page = new URL(unsubscribeUrl);
  const token = page.searchParams.get("token");
  if (page.protocol !== "https:" || !token) return undefined;
  const endpoint = new URL("/unsubscribe/one-click", page.origin);
  endpoint.searchParams.set("token", token);
  return {
    "List-Unsubscribe": `<${endpoint}>`,
    "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
  };
}

export function withUnsubscribeFooter(input: {
  html: string | null;
  text: string | null;
}): { html: string | null; text: string | null } {
  const token = "{{unsubscribe_url}}";
  return {
    html:
      input.html && !input.html.includes(token)
        ? `${input.html}\n<p><a href="${token}">Unsubscribe</a></p>`
        : input.html,
    text:
      input.text && !input.text.includes(token)
        ? `${input.text}\n\nUnsubscribe: ${token}`
        : input.text,
  };
}
