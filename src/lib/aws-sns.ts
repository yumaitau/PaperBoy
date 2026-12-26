import { verify, X509Certificate } from "node:crypto";
import { AWS_SES_MAX_EVENT_BYTES } from "@/lib/aws-ses-adapter";

export type AwsSnsEnvelope = {
  Message: string;
  MessageId: string;
  Signature: string;
  SignatureVersion: "1" | "2";
  SigningCertURL: string;
  Subject?: string;
  SubscribeURL?: string;
  Timestamp: string;
  Token?: string;
  TopicArn: string;
  Type:
    | "Notification"
    | "SubscriptionConfirmation"
    | "UnsubscribeConfirmation";
};

export class AwsSnsVerificationError extends Error {
  constructor(
    readonly code:
      | "CERTIFICATE_UNAVAILABLE"
      | "CONFIRMATION_FAILED"
      | "INVALID_MESSAGE"
      | "INVALID_SIGNATURE"
      | "TOPIC_MISMATCH",
  ) {
    super(code);
    this.name = "AwsSnsVerificationError";
  }
}

type Fetch = typeof fetch;
const AWS_SNS_MAX_CERTIFICATE_BYTES = 64 * 1024;
const AWS_SNS_CERTIFICATE_CACHE_MAX = 32;
const AWS_SNS_CERTIFICATE_CACHE_TTL_MS = 60 * 60 * 1000;
const certificateCache = new Map<
  string,
  { cert: X509Certificate; expiresAt: number }
>();

function isRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function requiredString(
  value: unknown,
  maximum: number,
): string | null {
  return typeof value === "string" &&
    value.length > 0 &&
    value.length <= maximum &&
    !/[\u0000\r]/.test(value)
    ? value
    : null;
}

function requiredLine(
  value: unknown,
  maximum: number,
): string | null {
  return typeof value === "string" &&
    value.length > 0 &&
    value.length <= maximum &&
    !/[\u0000-\u001f\u007f]/.test(value)
    ? value
    : null;
}

const AWS_SNS_TIMESTAMP_PATTERN =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

export function parseAwsSnsEnvelope(payload: unknown): AwsSnsEnvelope {
  if (!isRecord(payload)) {
    throw new AwsSnsVerificationError("INVALID_MESSAGE");
  }
  const type = requiredLine(payload.Type, 64);
  const message = requiredString(payload.Message, AWS_SES_MAX_EVENT_BYTES);
  const messageId = requiredLine(payload.MessageId, 128);
  const topicArn = requiredLine(payload.TopicArn, 512);
  const timestamp = requiredLine(payload.Timestamp, 64);
  const signatureVersion = requiredLine(payload.SignatureVersion, 1);
  const signature = requiredLine(payload.Signature, 4096);
  const signingCertURL = requiredLine(payload.SigningCertURL, 2048);
  if (
    (type !== "Notification" &&
      type !== "SubscriptionConfirmation" &&
      type !== "UnsubscribeConfirmation") ||
    !message ||
    !messageId ||
    !topicArn ||
    !timestamp ||
    !AWS_SNS_TIMESTAMP_PATTERN.test(timestamp) ||
    (signatureVersion !== "1" && signatureVersion !== "2") ||
    !signature ||
    signature.length % 4 !== 0 ||
    !/^[A-Za-z0-9+/]+={0,2}$/.test(signature) ||
    !signingCertURL ||
    Number.isNaN(new Date(timestamp).getTime())
  ) {
    throw new AwsSnsVerificationError("INVALID_MESSAGE");
  }
  const subject =
    payload.Subject === undefined
      ? undefined
      : requiredLine(payload.Subject, 1000);
  if (payload.Subject !== undefined && !subject) {
    throw new AwsSnsVerificationError("INVALID_MESSAGE");
  }
  const subscribeURL =
    payload.SubscribeURL === undefined
      ? undefined
      : requiredLine(payload.SubscribeURL, 2048);
  const token =
    payload.Token === undefined
      ? undefined
      : requiredLine(payload.Token, 4096);
  if (
    type !== "Notification" &&
    (!subscribeURL || !token)
  ) {
    throw new AwsSnsVerificationError("INVALID_MESSAGE");
  }
  return {
    Message: message,
    MessageId: messageId,
    Signature: signature,
    SignatureVersion: signatureVersion,
    SigningCertURL: signingCertURL,
    ...(subject ? { Subject: subject } : {}),
    ...(subscribeURL ? { SubscribeURL: subscribeURL } : {}),
    Timestamp: timestamp,
    ...(token ? { Token: token } : {}),
    TopicArn: topicArn,
    Type: type,
  };
}

function topicParts(topicArn: string): {
  hostname: string;
  region: string;
} | null {
  const match =
    /^arn:(aws|aws-cn|aws-us-gov):sns:([a-z0-9-]+):[0-9]{12}:[A-Za-z0-9_-]{1,256}$/.exec(
      topicArn,
    );
  if (!match) return null;
  const [, partition, region] = match;
  return {
    hostname:
      partition === "aws-cn"
        ? `sns.${region}.amazonaws.com.cn`
        : `sns.${region}.amazonaws.com`,
    region,
  };
}

function amazonSnsUrl(value: string, topicArn: string): URL {
  const topic = topicParts(topicArn);
  if (value !== value.trim() || /[\u0000-\u001f\u007f]/.test(value)) {
    throw new AwsSnsVerificationError("INVALID_MESSAGE");
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new AwsSnsVerificationError("INVALID_MESSAGE");
  }
  if (
    !topic ||
    url.protocol !== "https:" ||
    url.hostname.toLowerCase() !== topic.hostname ||
    url.username ||
    url.password ||
    url.hash ||
    url.port
  ) {
    throw new AwsSnsVerificationError("INVALID_MESSAGE");
  }
  return url;
}

async function boundedResponseText(
  response: Response,
  maximumBytes: number,
): Promise<string> {
  const declaredLength = response.headers.get("content-length")?.trim();
  if (declaredLength && /^\d+$/.test(declaredLength)) {
    const declared = Number(declaredLength);
    if (!Number.isFinite(declared) || declared > maximumBytes) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error("Response is too large.");
    }
  }
  if (!response.body) {
    if (typeof response.text !== "function") return "";
    const text = await response.text();
    if (Buffer.byteLength(text, "utf8") > maximumBytes) {
      throw new Error("Response is too large.");
    }
    return text;
  }

  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let byteLength = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      byteLength += value.byteLength;
      if (byteLength > maximumBytes) {
        await reader.cancel().catch(() => undefined);
        throw new Error("Response is too large.");
      }
      chunks.push(Buffer.from(value));
    }
    return Buffer.concat(chunks, byteLength).toString("utf8");
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    throw error;
  } finally {
    reader.releaseLock();
  }
}

export function awsSnsStringToSign(envelope: AwsSnsEnvelope): string {
  const pairs: [string, string][] =
    envelope.Type === "Notification"
      ? [
          ["Message", envelope.Message],
          ["MessageId", envelope.MessageId],
          ...(envelope.Subject
            ? ([["Subject", envelope.Subject]] as [string, string][])
            : []),
          ["Timestamp", envelope.Timestamp],
          ["TopicArn", envelope.TopicArn],
          ["Type", envelope.Type],
        ]
      : [
          ["Message", envelope.Message],
          ["MessageId", envelope.MessageId],
          ["SubscribeURL", envelope.SubscribeURL ?? ""],
          ["Timestamp", envelope.Timestamp],
          ["Token", envelope.Token ?? ""],
          ["TopicArn", envelope.TopicArn],
          ["Type", envelope.Type],
        ];
  return pairs.map(([name, value]) => `${name}\n${value}\n`).join("");
}

async function certificate(
  envelope: AwsSnsEnvelope,
  fetcher: Fetch,
  useCache: boolean,
): Promise<X509Certificate> {
  const url = amazonSnsUrl(envelope.SigningCertURL, envelope.TopicArn);
  if (
    url.search !== "" ||
    !/^\/SimpleNotificationService-[A-Za-z0-9]+\.pem$/.test(url.pathname)
  ) {
    throw new AwsSnsVerificationError("INVALID_MESSAGE");
  }
  const cacheKey = url.toString();
  if (useCache) {
    const cached = certificateCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      certificateCache.delete(cacheKey);
      certificateCache.set(cacheKey, cached);
      return cached.cert;
    }
    if (cached) {
      certificateCache.delete(cacheKey);
    }
  }
  let response: Response;
  try {
    response = await fetcher(url, {
      headers: { Accept: "application/x-pem-file,text/plain" },
      redirect: "manual",
      signal: AbortSignal.timeout(5000),
    });
  } catch {
    throw new AwsSnsVerificationError("CERTIFICATE_UNAVAILABLE");
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new AwsSnsVerificationError("CERTIFICATE_UNAVAILABLE");
  }
  let pem: string;
  try {
    pem = await boundedResponseText(response, AWS_SNS_MAX_CERTIFICATE_BYTES);
  } catch {
    throw new AwsSnsVerificationError("CERTIFICATE_UNAVAILABLE");
  }
  let parsed: X509Certificate;
  try {
    parsed = new X509Certificate(pem);
  } catch {
    throw new AwsSnsVerificationError("CERTIFICATE_UNAVAILABLE");
  }
  const nowMs = Date.now();
  const validFromMs = parsed.validFromDate.getTime();
  const validToMs = parsed.validToDate.getTime();
  if (
    !Number.isFinite(validFromMs) ||
    validFromMs > nowMs ||
    !Number.isFinite(validToMs) ||
    validToMs <= nowMs
  ) {
    throw new AwsSnsVerificationError("CERTIFICATE_UNAVAILABLE");
  }
  if (useCache) {
    if (certificateCache.size >= AWS_SNS_CERTIFICATE_CACHE_MAX) {
      const oldest = certificateCache.keys().next().value;
      if (oldest) certificateCache.delete(oldest);
    }
    certificateCache.set(cacheKey, {
      cert: parsed,
      expiresAt: Math.min(nowMs + AWS_SNS_CERTIFICATE_CACHE_TTL_MS, validToMs),
    });
  }
  return parsed;
}

export async function verifyAwsSnsEnvelope(input: {
  expectedTopicArn: string;
  fetcher?: Fetch;
  payload: unknown;
}): Promise<AwsSnsEnvelope> {
  const envelope = parseAwsSnsEnvelope(input.payload);
  if (envelope.TopicArn !== input.expectedTopicArn) {
    throw new AwsSnsVerificationError("TOPIC_MISMATCH");
  }
  const cert = await certificate(
    envelope,
    input.fetcher ?? fetch,
    !input.fetcher,
  );
  let valid: boolean;
  try {
    valid = verify(
      envelope.SignatureVersion === "2" ? "RSA-SHA256" : "RSA-SHA1",
      Buffer.from(awsSnsStringToSign(envelope), "utf8"),
      cert.publicKey,
      Buffer.from(envelope.Signature, "base64"),
    );
  } catch {
    valid = false;
  }
  if (!valid) {
    throw new AwsSnsVerificationError("INVALID_SIGNATURE");
  }
  return envelope;
}

export async function confirmAwsSnsSubscription(input: {
  envelope: AwsSnsEnvelope;
  fetcher?: Fetch;
}): Promise<void> {
  const subscribeURL = input.envelope.SubscribeURL;
  if (
    input.envelope.Type !== "SubscriptionConfirmation" ||
    !subscribeURL ||
    !input.envelope.Token
  ) {
    throw new AwsSnsVerificationError("INVALID_MESSAGE");
  }
  const url = amazonSnsUrl(subscribeURL, input.envelope.TopicArn);
  if (
    url.pathname !== "/" ||
    url.searchParams.getAll("Action").length !== 1 ||
    url.searchParams.get("Action") !== "ConfirmSubscription" ||
    url.searchParams.getAll("TopicArn").length !== 1 ||
    url.searchParams.get("TopicArn") !== input.envelope.TopicArn ||
    url.searchParams.getAll("Token").length !== 1 ||
    url.searchParams.get("Token") !== input.envelope.Token
  ) {
    throw new AwsSnsVerificationError("INVALID_MESSAGE");
  }
  try {
    const response = await (input.fetcher ?? fetch)(url, {
      redirect: "manual",
      signal: AbortSignal.timeout(5000),
    });
    await response.body?.cancel().catch(() => undefined);
    if (!response.ok) {
      throw new Error("Confirmation failed");
    }
  } catch {
    throw new AwsSnsVerificationError("CONFIRMATION_FAILED");
  }
}
