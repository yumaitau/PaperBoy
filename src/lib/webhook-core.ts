import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";
import { mailboxAddress } from "@/lib/email-core";
import type { MessageEventType } from "@/lib/message-event-core";

const ENCRYPTION_ALGORITHM = "aes-256-gcm";
const ENCRYPTION_VERSION = "v1";
const ENCRYPTION_AAD_PREFIX = "paperboy:webhook-secret:v1";

export const WEBHOOK_DELIVERY_STATUSES = [
  "queued",
  "sending",
  "delivered",
  "failed",
] as const;
export const WEBHOOK_SIGNATURE_TOLERANCE_SECONDS = 5 * 60;
export const WEBHOOK_URL_MAX_LENGTH = 2_048;

export type WebhookDeliveryStatus =
  (typeof WEBHOOK_DELIVERY_STATUSES)[number];

export type WebhookErrorCode =
  | "CONFIGURATION_INVALID"
  | "ENDPOINT_DISABLED"
  | "EVENT_IN_PROGRESS"
  | "EVENT_NOT_FOUND"
  | "INVALID_INPUT"
  | "INVALID_LIST_FILTER"
  | "INVALID_URL"
  | "MEMBERSHIP_REQUIRED"
  | "SECRET_UNAVAILABLE"
  | "SEVERAL_WEBHOOKS"
  | "WEBHOOK_NOT_FOUND";

export class WebhookError extends Error {
  constructor(readonly code: WebhookErrorCode) {
    super(code);
    this.name = "WebhookError";
  }
}

type WebhookSecretContext = {
  endpointId: string;
  orgId: string;
};

function encryptionAad(context: WebhookSecretContext): Buffer {
  return Buffer.from(
    `${ENCRYPTION_AAD_PREFIX}:${context.orgId}:${context.endpointId}`,
    "utf8",
  );
}

function decodeSigningSecret(secret: string): Buffer {
  if (!secret.startsWith("whsec_")) {
    throw new WebhookError("SECRET_UNAVAILABLE");
  }

  const encoded = secret.slice("whsec_".length);

  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) {
    throw new WebhookError("SECRET_UNAVAILABLE");
  }

  const decoded = Buffer.from(encoded, "base64");

  if (decoded.length < 16 || decoded.length > 64) {
    throw new WebhookError("SECRET_UNAVAILABLE");
  }

  return decoded;
}

export function createWebhookSigningSecret(): string {
  return `whsec_${randomBytes(32).toString("base64")}`;
}

export function parseWebhookEncryptionKey(value: unknown): Buffer {
  if (typeof value !== "string") {
    throw new WebhookError("CONFIGURATION_INVALID");
  }

  const encoded = value.trim();

  if (!encoded || encoded.length > 64) {
    throw new WebhookError("CONFIGURATION_INVALID");
  }

  if (/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) {
    const key = Buffer.from(encoded, "base64");
    const canonical = key.toString("base64");
    if (
      key.length === 32 &&
      (encoded === canonical || encoded === canonical.replace(/=+$/, ""))
    ) {
      return key;
    }
    throw new WebhookError("CONFIGURATION_INVALID");
  }

  if (/^[A-Za-z0-9_-]+={0,2}$/.test(encoded)) {
    const unpadded = encoded.replace(/=+$/, "");
    const key = Buffer.from(unpadded, "base64url");
    if (key.length === 32 && key.toString("base64url") === unpadded) {
      return key;
    }
  }

  throw new WebhookError("CONFIGURATION_INVALID");
}

export function configuredWebhookEncryptionKey(): Buffer {
  return parseWebhookEncryptionKey(
    process.env.PAPERBOY_WEBHOOK_ENCRYPTION_KEY,
  );
}

export function encryptWebhookSigningSecret(input: {
  context: WebhookSecretContext;
  encryptionKey: Buffer;
  secret: string;
}): string {
  decodeSigningSecret(input.secret);

  if (input.encryptionKey.length !== 32) {
    throw new WebhookError("CONFIGURATION_INVALID");
  }

  const iv = randomBytes(12);
  const cipher = createCipheriv(
    ENCRYPTION_ALGORITHM,
    input.encryptionKey,
    iv,
  );
  cipher.setAAD(encryptionAad(input.context));
  const ciphertext = Buffer.concat([
    cipher.update(input.secret, "utf8"),
    cipher.final(),
  ]);
  const tag = cipher.getAuthTag();

  return [
    ENCRYPTION_VERSION,
    iv.toString("base64url"),
    tag.toString("base64url"),
    ciphertext.toString("base64url"),
  ].join(".");
}

export function decryptWebhookSigningSecret(input: {
  context: WebhookSecretContext;
  encryptedSecret: string;
  encryptionKey: Buffer;
}): string {
  if (input.encryptionKey.length !== 32) {
    throw new WebhookError("CONFIGURATION_INVALID");
  }

  const parts = input.encryptedSecret.split(".");
  const [version, encodedIv, encodedTag, encodedCiphertext] = parts;

  if (
    parts.length !== 4 ||
    version !== ENCRYPTION_VERSION ||
    !encodedIv ||
    !encodedTag ||
    !encodedCiphertext ||
    !/^[A-Za-z0-9_-]+$/.test(encodedIv) ||
    !/^[A-Za-z0-9_-]+$/.test(encodedTag) ||
    !/^[A-Za-z0-9_-]+$/.test(encodedCiphertext)
  ) {
    throw new WebhookError("SECRET_UNAVAILABLE");
  }

  try {
    const iv = Buffer.from(encodedIv, "base64url");
    const tag = Buffer.from(encodedTag, "base64url");
    const ciphertext = Buffer.from(encodedCiphertext, "base64url");

    if (iv.length !== 12 || tag.length !== 16 || ciphertext.length === 0) {
      throw new Error("Invalid envelope");
    }

    const decipher = createDecipheriv(
      ENCRYPTION_ALGORITHM,
      input.encryptionKey,
      iv,
    );
    decipher.setAAD(encryptionAad(input.context));
    decipher.setAuthTag(tag);
    const secret = Buffer.concat([
      decipher.update(ciphertext),
      decipher.final(),
    ]).toString("utf8");
    decodeSigningSecret(secret);
    return secret;
  } catch {
    throw new WebhookError("SECRET_UNAVAILABLE");
  }
}

/**
 * Webhook deliveries run from the worker's network position, so by default
 * they may not target loopback, private, link-local, CGNAT, multicast or
 * reserved addresses (including IPv4-mapped and NAT64 forms). Self-hosters
 * who deliberately post to internal services opt in with
 * PAPERBOY_WEBHOOK_ALLOW_PRIVATE_NETWORKS=true.
 */
export function webhookPrivateNetworksAllowed(
  environment: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  return environment.PAPERBOY_WEBHOOK_ALLOW_PRIVATE_NETWORKS === "true";
}

function ipv4Octets(address: string): number[] | null {
  const parts = address.split(".");
  if (parts.length !== 4) return null;
  const octets = parts.map((part) => (/^\d{1,3}$/.test(part) ? Number(part) : NaN));
  return octets.every((octet) => octet >= 0 && octet <= 255) ? octets : null;
}

function isNonPublicIpv4([a, b, c]: number[]): boolean {
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    // 192.0.0.0/24 (IETF protocols) and 192.0.2.0/24 (TEST-NET-1). The rest is public.
    (a === 192 && b === 0 && (c === 0 || c === 2)) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19)) ||
    // 198.51.100.0/24 (TEST-NET-2) and 203.0.113.0/24 (TEST-NET-3), RFC 5737
    (a === 198 && b === 51 && c === 100) ||
    (a === 203 && b === 0 && c === 113) ||
    a >= 224
  );
}

function ipv6Groups(address: string): number[] | null {
  let value = address.toLowerCase().replace(/^\[|\]$/g, "");
  const zone = value.indexOf("%");
  if (zone !== -1) value = value.slice(0, zone);
  if (!value.includes(":")) return null;
  const tail: number[] = [];
  const lastColon = value.lastIndexOf(":");
  const dotted = ipv4Octets(value.slice(lastColon + 1));
  if (dotted) {
    tail.push((dotted[0] << 8) | dotted[1], (dotted[2] << 8) | dotted[3]);
    const prefix = value.slice(0, lastColon + 1);
    value = prefix.endsWith("::") ? prefix : prefix.slice(0, -1);
  }
  const halves = value.split("::");
  if (halves.length > 2) return null;
  const parse = (part: string) =>
    part === ""
      ? []
      : part.split(":").map((group) => (/^[0-9a-f]{1,4}$/.test(group) ? parseInt(group, 16) : NaN));
  const head = parse(halves[0]);
  const rest = halves.length === 2 ? parse(halves[1]) : [];
  const fill = 8 - head.length - rest.length - tail.length;
  if (halves.length === 1 ? fill !== 0 : fill < 0) return null;
  const groups = [...head, ...new Array<number>(fill).fill(0), ...rest, ...tail];
  return groups.length === 8 && groups.every((group) => Number.isInteger(group)) ? groups : null;
}

/** True when `address` parses as an IPv4 or IPv6 literal. */
export function isIpAddressLiteral(address: string): boolean {
  return ipv4Octets(address) !== null || ipv6Groups(address) !== null;
}

/** True for any address a tenant webhook must not reach by default. */
export function isNonPublicAddress(address: string): boolean {
  const v4 = ipv4Octets(address);
  if (v4) return isNonPublicIpv4(v4);
  const g = ipv6Groups(address);
  if (!g) return false;
  const embedded = [g[6] >> 8, g[6] & 0xff, g[7] >> 8, g[7] & 0xff];
  if (g.slice(0, 5).every((x) => x === 0) && (g[5] === 0xffff || g[5] === 0)) {
    // ::ffff:a.b.c.d, ::a.b.c.d, ::1 and ::
    return g[5] === 0 && g[6] === 0 && g[7] <= 1 ? true : isNonPublicIpv4(embedded);
  }
  // ::ffff:0:a.b.c.d (RFC 2765 IPv4-translated addresses)
  if (g.slice(0, 4).every((x) => x === 0) && g[4] === 0xffff && g[5] === 0) {
    return isNonPublicIpv4(embedded);
  }
  // 64:ff9b:1::/48 (RFC 8215 local-use NAT64) is always private
  if (g[0] === 0x64 && g[1] === 0xff9b && g[2] === 1) return true;
  // 64:ff9b::/96 (RFC 6052 well-known NAT64 prefix)
  if (g[0] === 0x64 && g[1] === 0xff9b) return isNonPublicIpv4(embedded);
  return (
    // 100::/64 (RFC 6666 discard-only)
    (g[0] === 0x0100 && g[1] === 0 && g[2] === 0 && g[3] === 0) ||
    (g[0] & 0xfe00) === 0xfc00 ||
    (g[0] & 0xffc0) === 0xfe80 ||
    // fec0::/10 (deprecated site-local)
    (g[0] & 0xffc0) === 0xfec0 ||
    (g[0] & 0xff00) === 0xff00 ||
    // 2001::/32 (Teredo, RFC 4380)
    (g[0] === 0x2001 && g[1] === 0x0000) ||
    // 2001:2::/48 (benchmarking, RFC 5180)
    (g[0] === 0x2001 && g[1] === 0x0002 && g[2] === 0) ||
    // 2001:10::/28 (ORCHID) and 2001:20::/28 (ORCHIDv2)
    (g[0] === 0x2001 && ((g[1] & 0xfff0) === 0x0010 || (g[1] & 0xfff0) === 0x0020)) ||
    // 2001:db8::/32 (documentation, RFC 3849)
    (g[0] === 0x2001 && g[1] === 0x0db8) ||
    // 2002::/16 (deprecated 6to4, RFC 7526 — embeds IPv4)
    g[0] === 0x2002
  );
}

/** True when `address` parses as an IPv4 (127.0.0.0/8) or IPv6 (::1) loopback literal. */
export function isLoopbackIp(address: string): boolean {
  const v4 = ipv4Octets(address);
  if (v4) return v4[0] === 127;
  const g = ipv6Groups(address);
  if (!g) return false;
  return (
    g[0] === 0 &&
    g[1] === 0 &&
    g[2] === 0 &&
    g[3] === 0 &&
    g[4] === 0 &&
    g[5] === 0 &&
    g[6] === 0 &&
    g[7] === 1
  );
}

function isLoopbackHost(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  return (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    isLoopbackIp(host)
  );
}

export function parseWebhookUrl(
  value: unknown,
  options: { allowInsecureLoopback?: boolean; allowPrivateNetwork?: boolean } = {},
): string {
  if (typeof value !== "string" || /[\u0000-\u001f\u007f]/.test(value)) {
    throw new WebhookError("INVALID_URL");
  }

  const raw = value.trim();

  if (!raw || raw.length > WEBHOOK_URL_MAX_LENGTH) {
    throw new WebhookError("INVALID_URL");
  }

  let url: URL;

  try {
    url = new URL(raw);
  } catch {
    throw new WebhookError("INVALID_URL");
  }

  const hostname = url.hostname.toLowerCase();
  const normalizedHost = hostname.replace(/\.+$/, "");
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(normalizedHost);
  const insecureLoopback =
    url.protocol === "http:" &&
    loopback &&
    options.allowInsecureLoopback === true;

  if (
    (url.protocol !== "https:" && !insecureLoopback) ||
    url.username ||
    url.password ||
    url.hash
  ) {
    throw new WebhookError("INVALID_URL");
  }

  const allowPrivate = options.allowPrivateNetwork ?? webhookPrivateNetworksAllowed();
  const devLoopback = options.allowInsecureLoopback === true && isLoopbackHost(hostname);
  if (
    !allowPrivate &&
    !devLoopback &&
    (normalizedHost === "localhost" ||
      normalizedHost.endsWith(".localhost") ||
      normalizedHost.endsWith(".local") ||
      normalizedHost.endsWith(".internal") ||
      normalizedHost.endsWith(".home.arpa") ||
      (!normalizedHost.includes(".") && !normalizedHost.startsWith("[")) ||
      isNonPublicAddress(normalizedHost))
  ) {
    throw new WebhookError("INVALID_URL");
  }

  const normalized = url.toString();
  if (normalized.length > WEBHOOK_URL_MAX_LENGTH) {
    throw new WebhookError("INVALID_URL");
  }

  return normalized;
}

export function parseWebhookConfigurationInput(
  value: unknown,
  options?: { allowInsecureLoopback?: boolean },
): { url: string } {
  const prototype =
    value && typeof value === "object" ? Object.getPrototypeOf(value) : null;
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    (prototype !== Object.prototype && prototype !== null)
  ) {
    throw new WebhookError("INVALID_INPUT");
  }

  const input = value as Record<string, unknown>;

  if (Object.keys(input).some((key) => key !== "url")) {
    throw new WebhookError("INVALID_INPUT");
  }

  return { url: parseWebhookUrl(input.url, options) };
}

export function webhookEventBody(input: {
  createdAt: Date;
  environment: "live" | "test";
  messageId: string;
  type: MessageEventType;
}): string {
  return JSON.stringify({
    created_at: input.createdAt.toISOString(),
    data: {
      email_id: input.messageId,
      environment: input.environment,
    },
    type: `email.${input.type}`,
  });
}

/**
 * The addresses of a received email that fit in its webhook, which is stored in
 * at most 65,536 characters. Hundreds do, unless they are made to be long.
 */
function announcedRecipients(to: string[]): string[] {
  let room = 50_000;
  return to.map(mailboxAddress).filter((address) => {
    room -= JSON.stringify(address).length + 1;
    return room >= 0;
  });
}

export function receivedEmailWebhookBody(input: {
  createdAt: Date;
  environment: "live" | "test";
  from: string;
  messageId: string | null;
  receivedEmailId: string;
  subject: string;
  to: string[];
}): string {
  return JSON.stringify({
    created_at: input.createdAt.toISOString(),
    data: {
      email_id: input.receivedEmailId,
      environment: input.environment,
      from: mailboxAddress(input.from),
      message_id: input.messageId,
      subject: input.subject,
      to: announcedRecipients(input.to),
    },
    type: "email.received",
  });
}

export function signWebhook(input: {
  body: string;
  id: string;
  secret: string;
  timestamp: number;
}): string {
  if (!Number.isSafeInteger(input.timestamp) || input.timestamp < 0) {
    throw new WebhookError("INVALID_INPUT");
  }

  const signature = createHmac("sha256", decodeSigningSecret(input.secret))
    .update(`${input.id}.${input.timestamp}.${input.body}`, "utf8")
    .digest("base64");
  return `v1,${signature}`;
}

type WebhookHeaders = Headers | Record<string, string | undefined>;

function headerValue(headers: WebhookHeaders, name: string): string | null {
  if (headers instanceof Headers) {
    return headers.get(name);
  }

  const entry = Object.entries(headers).find(
    ([key]) => key.toLowerCase() === name,
  );
  return typeof entry?.[1] === "string" ? entry[1] : null;
}

export function verifyWebhookSignature(input: {
  body: string;
  headers: WebhookHeaders;
  now?: Date;
  secret: string;
  toleranceSeconds?: number;
}): boolean {
  try {
    const id = headerValue(input.headers, "webhook-id");
    const timestampText = headerValue(input.headers, "webhook-timestamp");
    const signatures = headerValue(input.headers, "webhook-signature");

    if (
      !id ||
      !timestampText ||
      !signatures ||
      signatures.length > 4096 ||
      !/^\d{1,12}$/.test(timestampText)
    ) {
      return false;
    }

    const timestamp = Number(timestampText);
    const tolerance =
      input.toleranceSeconds ?? WEBHOOK_SIGNATURE_TOLERANCE_SECONDS;
    const nowSeconds = Math.floor((input.now ?? new Date()).getTime() / 1000);

    if (
      !Number.isSafeInteger(timestamp) ||
      !Number.isSafeInteger(nowSeconds) ||
      !Number.isFinite(tolerance) ||
      tolerance < 0 ||
      Math.abs(nowSeconds - timestamp) > tolerance
    ) {
      return false;
    }

    const expected = Buffer.from(
      signWebhook({ body: input.body, id, secret: input.secret, timestamp }).slice(
        "v1,".length,
      ),
      "base64",
    );

    const candidates = signatures.trim().split(/\s+/);
    if (candidates.length > 16) {
      return false;
    }

    return candidates.some((candidate) => {
      const [version, encoded, extra] = candidate.split(",");

      if (
        version !== "v1" ||
        !encoded ||
        encoded.length > 128 ||
        encoded.length % 4 !== 0 ||
        extra !== undefined ||
        !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)
      ) {
        return false;
      }

      const actual = Buffer.from(encoded, "base64");
      return (
        actual.toString("base64") === encoded &&
        actual.length === expected.length &&
        timingSafeEqual(actual, expected)
      );
    });
  } catch {
    return false;
  }
}
