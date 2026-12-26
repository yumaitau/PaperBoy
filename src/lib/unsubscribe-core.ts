import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";

const TOKEN_PREFIX = "pbunsub_v2";
const TOKEN_CONTEXT = "paperboy:unsubscribe:v2";
const ENCRYPTION_ALGORITHM = "aes-256-gcm";
const IV_BYTES = 12;
const TAG_BYTES = 16;
const UUID_BYTES = 16;
const LEGACY_TOKEN_PREFIX = "pbunsub_v1";
const LEGACY_TOKEN_CONTEXT = "paperboy:unsubscribe:v1";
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

/** Who a link was sent to. Links from before version 2 only name the contact. */
export type UnsubscribeLink = {
  contactId: string;
  mailed: { email: string; orgId: string } | null;
};

function uuidBytes(value: string, name: string): Buffer {
  if (!UUID_PATTERN.test(value)) {
    throw new TypeError(`A valid ${name} UUID is required.`);
  }
  return Buffer.from(value.replaceAll("-", ""), "hex");
}

function uuidText(bytes: Buffer): string {
  return bytes
    .toString("hex")
    .replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, "$1-$2-$3-$4-$5");
}

function encryptionKey(key: Buffer): Buffer {
  return createHmac("sha256", key).update(TOKEN_CONTEXT, "utf8").digest();
}

/**
 * The token names the mailed address, so an opt-out still works after the
 * contact, its audience, or the broadcast is deleted. It is encrypted because
 * links end up in browser histories and access logs.
 */
export function createUnsubscribeToken(input: {
  contactId: string;
  email: string;
  key?: Buffer;
  orgId: string;
}): string {
  if (!input.email) throw new TypeError("An email address is required.");
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv(
    ENCRYPTION_ALGORITHM,
    encryptionKey(input.key ?? parseUnsubscribeSigningKey()),
    iv,
  );
  const ciphertext = Buffer.concat([
    cipher.update(uuidBytes(input.orgId, "organization")),
    cipher.update(uuidBytes(input.contactId, "contact")),
    cipher.update(input.email, "utf8"),
    cipher.final(),
  ]);
  return `${TOKEN_PREFIX}.${Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString("base64url")}`;
}

export function readUnsubscribeToken(input: {
  key?: Buffer;
  token: string;
}): UnsubscribeLink | null {
  if (typeof input.token !== "string" || input.token.length > 512) return null;
  if (!input.token.startsWith(`${TOKEN_PREFIX}.`)) {
    const contactId = readLegacyToken(input);
    return contactId ? { contactId, mailed: null } : null;
  }

  const encoded = input.token.slice(TOKEN_PREFIX.length + 1);
  const bytes = Buffer.from(encoded, "base64url");
  const headerBytes = IV_BYTES + TAG_BYTES;
  if (
    bytes.toString("base64url") !== encoded ||
    bytes.length <= headerBytes + 2 * UUID_BYTES
  ) {
    return null;
  }
  const decipher = createDecipheriv(
    ENCRYPTION_ALGORITHM,
    encryptionKey(input.key ?? parseUnsubscribeSigningKey()),
    bytes.subarray(0, IV_BYTES),
  );
  decipher.setAuthTag(bytes.subarray(IV_BYTES, headerBytes));
  let content: Buffer;
  try {
    content = Buffer.concat([
      decipher.update(bytes.subarray(headerBytes)),
      decipher.final(),
    ]);
  } catch {
    return null;
  }
  return {
    contactId: uuidText(content.subarray(UUID_BYTES, 2 * UUID_BYTES)),
    mailed: {
      email: content.subarray(2 * UUID_BYTES).toString("utf8"),
      orgId: uuidText(content.subarray(0, UUID_BYTES)),
    },
  };
}

function legacySignature(payload: string, key: Buffer): Buffer {
  return createHmac("sha256", key)
    .update(`${LEGACY_TOKEN_CONTEXT}.${payload}`, "utf8")
    .digest();
}

/** Mail sent before version 2 still carries these links, and they never expire. */
function readLegacyToken(input: { key?: Buffer; token: string }): string | null {
  const parts = input.token.split(".");
  if (parts.length !== 3) return null;
  const [prefix, payload, encodedSignature] = parts;
  if (
    prefix !== LEGACY_TOKEN_PREFIX ||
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
  const expected = legacySignature(payload, input.key ?? parseUnsubscribeSigningKey());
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
  email: string;
  key?: Buffer;
  orgId: string;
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
  url.searchParams.set("token", createUnsubscribeToken(input));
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
