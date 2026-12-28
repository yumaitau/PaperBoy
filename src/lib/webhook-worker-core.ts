import {
  configuredWebhookEncryptionKey,
  decryptWebhookSigningSecret,
  isIpAddressLiteral,
  isLoopbackIp,
  isNonPublicAddress,
  signWebhook,
  webhookPrivateNetworksAllowed,
  WebhookError,
} from "@/lib/webhook-core";
import {
  DELIVERY_LEASE_MS,
  nextRetryAt,
  recordAccepted,
  RETRY_DELAYS_MS,
} from "@/lib/worker-core";

export const WEBHOOK_HTTP_TIMEOUT_MS = 10_000;

const FOUR_HOURS_MS = 4 * 60 * 60 * 1000;

/**
 * Unlike an email, which is soon out of date, an event is still wanted once the
 * receiver is back. So go on for more than a day, which covers a night or a
 * Sunday when nobody is there to repair it.
 */
export const WEBHOOK_RETRY_DELAYS_MS: readonly number[] = [
  ...RETRY_DELAYS_MS,
  ...Array<number>(6).fill(FOUR_HOURS_MS),
];
export const MAX_WEBHOOK_ATTEMPTS = WEBHOOK_RETRY_DELAYS_MS.length + 1;

export type WebhookClaim = {
  attemptCount: number;
  body: string;
  encryptedSecret: string;
  endpointId: string;
  eventId: string;
  id: string;
  orgId: string;
  url: string;
};

export type WebhookStore = {
  claim: (input: {
    deliveryId?: string;
    leaseExpiresAt: Date;
    now: Date;
    workerId: string;
  }) => Promise<WebhookClaim | null>;
  markDelivered: (input: {
    attemptCount: number;
    deliveryId: string;
    now: Date;
    responseStatus: number;
    workerId: string;
  }) => Promise<boolean>;
  markFailed: (input: {
    attemptCount: number;
    code: string;
    deliveryId: string;
    now: Date;
    reason: string;
    responseStatus: number | null;
    workerId: string;
  }) => Promise<boolean>;
  markRetry: (input: {
    attemptCount: number;
    code: string;
    deliveryId: string;
    nextAttemptAt: Date;
    now: Date;
    reason: string;
    responseStatus: number | null;
    workerId: string;
  }) => Promise<boolean>;
};

export type WebhookWorkerResult =
  | { state: "idle" }
  | {
      deliveryId: string;
      state: "delivered" | "failed" | "lease-lost" | "retry";
    };

type WebhookFailure = {
  code: string;
  reason: string;
  responseStatus: number | null;
  retryable: boolean;
};

export class WebhookDeliveryError extends Error {
  constructor(readonly failure: WebhookFailure) {
    super(failure.code);
    this.name = "WebhookDeliveryError";
  }
}

function httpFailure(status: number): WebhookDeliveryError {
  return new WebhookDeliveryError({
    code: `webhook_http_${status}`,
    reason: `Webhook endpoint returned ${status}.`,
    responseStatus: status,
    retryable: status === 408 || status === 429 || status >= 500,
  });
}

function deliveryFailure(error: unknown): WebhookFailure {
  if (error instanceof WebhookDeliveryError) {
    return error.failure;
  }

  if (error instanceof WebhookError) {
    return {
      code: "webhook_secret_unavailable",
      reason: "Webhook signing secret is unavailable.",
      responseStatus: null,
      retryable: true,
    };
  }

  // Timeouts and refused connections land here, but so would a bug, and every
  // delivery would then look like an unreachable endpoint. Name the error.
  console.error(
    `PaperBoy webhook delivery failed without a response: ${describeError(error)}.`,
  );
  return {
    code: "webhook_network_error",
    reason: "Webhook endpoint could not be reached.",
    responseStatus: null,
    retryable: true,
  };
}

/** The error type and system code only; messages can contain customer URLs. */
function describeError(error: unknown): string {
  if (!(error instanceof Error)) return "unknown error";
  const { code } = (error.cause ?? error) as { code?: unknown };
  return typeof code === "string" ? `${error.name} (${code})` : error.name;
}

export type HostResolver = (hostname: string) => Promise<string[]>;

export const DOH_ENDPOINT = "https://cloudflare-dns.com/dns-query";
const DOH_TIMEOUT_MS = 5_000;
const DNS_TYPE_A = 1;
const DNS_TYPE_AAAA = 28;
const MAX_DOH_RESPONSE_BYTES = 256 * 1024;

type DohAnswer = { data?: unknown; type?: unknown };
type DohResponse = { Answer?: DohAnswer[]; Status?: unknown };

async function readBoundedDohJson(response: Response): Promise<unknown> {
  const rawLength = response.headers.get("content-length")?.trim();
  if (rawLength && /^\d+$/.test(rawLength)) {
    const contentLength = Number(rawLength);
    if (!Number.isFinite(contentLength) || contentLength > MAX_DOH_RESPONSE_BYTES) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error("DNS-over-HTTPS response exceeded size limit.");
    }
  }

  if (!response.body) {
    const text = await response.text();
    if (new TextEncoder().encode(text).byteLength > MAX_DOH_RESPONSE_BYTES) {
      throw new Error("DNS-over-HTTPS response exceeded size limit.");
    }
    return JSON.parse(text) as unknown;
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      totalBytes += value.byteLength;
      if (totalBytes > MAX_DOH_RESPONSE_BYTES) {
        await reader.cancel().catch(() => undefined);
        throw new Error("DNS-over-HTTPS response exceeded size limit.");
      }
      chunks.push(value);
    }
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    throw error;
  } finally {
    reader.releaseLock();
  }

  const combined = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return JSON.parse(
    new TextDecoder("utf-8", { fatal: true }).decode(combined),
  ) as unknown;
}

/**
 * Resolve a host with DNS-over-HTTPS (Cloudflare dns-json, A and AAAA).
 * `node:dns` does not exist on Workers. CNAME chains are followed by the
 * resolver; only the final A/AAAA records are returned. Throws when the host
 * has no addresses or the lookup fails, so the caller treats it as a network
 * error and retries.
 */
export function createDohResolver(
  options: { endpoint?: string; fetch?: typeof fetch; timeoutMs?: number } = {},
): HostResolver {
  const endpoint = options.endpoint ?? DOH_ENDPOINT;

  async function query(name: string, type: "A" | "AAAA"): Promise<string[]> {
    const url = new URL(endpoint);
    url.searchParams.set("name", name);
    url.searchParams.set("type", type);
    const response = await (options.fetch ?? fetch)(url.toString(), {
      headers: { accept: "application/dns-json" },
      // Not "error": workerd throws on it. A 3xx is refused below as non-OK.
      redirect: "manual",
      signal: AbortSignal.timeout(options.timeoutMs ?? DOH_TIMEOUT_MS),
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error(`DNS-over-HTTPS lookup failed with HTTP ${response.status}.`);
    }
    const rawBody: unknown = await readBoundedDohJson(response);
    const body =
      rawBody && typeof rawBody === "object" && !Array.isArray(rawBody)
        ? (rawBody as DohResponse)
        : null;
    // 0 = NOERROR, 3 = NXDOMAIN (no records); anything else is a resolver failure.
    if (!body || (body.Status !== 0 && body.Status !== 3)) {
      throw new Error("DNS-over-HTTPS lookup failed.");
    }
    const wanted = type === "A" ? DNS_TYPE_A : DNS_TYPE_AAAA;
    return (Array.isArray(body.Answer) ? body.Answer : [])
      .filter(
        (answer): answer is { data: string; type: number } =>
          Boolean(answer) &&
          typeof answer === "object" &&
          !Array.isArray(answer) &&
          answer.type === wanted &&
          typeof answer.data === "string",
      )
      .map((answer) => answer.data);
  }

  return async (hostname) => {
    const host = hostname.replace(/^\[|\]$/g, "");
    if (/^[\d.]+$/.test(host) || host.includes(":")) return [host];
    const [v4, v6] = await Promise.all([query(host, "A"), query(host, "AAAA")]);
    const addresses = [...v4, ...v6];
    if (addresses.length === 0) {
      throw new Error("Webhook host has no A or AAAA records.");
    }
    return addresses;
  };
}

const resolveHost: HostResolver = createDohResolver();

/**
 * Re-check the destination right before each delivery: the stored URL may
 * name a DNS host that resolves inward, or predate the save-time check.
 * Resolution uses DNS-over-HTTPS (see `createDohResolver`). DNS can still
 * change between this lookup and the connection; on Cloudflare Workers the
 * runtime's fetch() cannot reach private or loopback addresses anyway, so this
 * check is defence in depth there and the primary guard on self-hosted runs.
 */
async function assertDeliverableDestination(
  url: string,
  resolve: HostResolver,
): Promise<void> {
  if (/[\u0000-\u001f\u007f]/.test(url)) {
    throw new WebhookDeliveryError({
      code: "webhook_destination_blocked",
      reason: "Webhook endpoint URL is not valid.",
      responseStatus: null,
      retryable: false,
    });
  }
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new WebhookDeliveryError({
      code: "webhook_destination_blocked",
      reason: "Webhook endpoint URL is not valid.",
      responseStatus: null,
      retryable: false,
    });
  }
  if (
    (parsed.protocol !== "https:" && parsed.protocol !== "http:") ||
    parsed.username ||
    parsed.password ||
    parsed.hash ||
    !parsed.hostname
  ) {
    throw new WebhookDeliveryError({
      code: "webhook_destination_blocked",
      reason: "Webhook endpoint must use an HTTPS URL without embedded credentials.",
      responseStatus: null,
      retryable: false,
    });
  }
  if (webhookPrivateNetworksAllowed()) return;
  const normalizedHost = parsed.hostname.toLowerCase().replace(/\.+$/, "");
  if (
    normalizedHost.endsWith(".local") ||
    normalizedHost.endsWith(".internal") ||
    normalizedHost.endsWith(".home.arpa")
  ) {
    throw new WebhookDeliveryError({
      code: "webhook_destination_blocked",
      reason: "Webhook endpoint resolves to a private or reserved network address.",
      responseStatus: null,
      retryable: false,
    });
  }
  let addresses: string[];
  try {
    addresses = await resolve(parsed.hostname);
  } catch (error) {
    console.error(
      `PaperBoy could not resolve a webhook host: ${describeError(error)}.`,
    );
    throw new WebhookDeliveryError({
      code: "webhook_network_error",
      reason: "Webhook endpoint could not be reached.",
      responseStatus: null,
      retryable: true,
    });
  }
  const devLoopbackOnly =
    process.env.NODE_ENV !== "production" &&
    addresses.length > 0 &&
    addresses.every((address) => isLoopbackIp(address));
  if (parsed.protocol === "http:" && !devLoopbackOnly) {
    throw new WebhookDeliveryError({
      code: "webhook_destination_blocked",
      reason: "Webhook endpoint must use HTTPS.",
      responseStatus: null,
      retryable: false,
    });
  }
  if (
    addresses.length === 0 ||
    (!devLoopbackOnly &&
      addresses.some(
        (address) => !isIpAddressLiteral(address) || isNonPublicAddress(address),
      ))
  ) {
    throw new WebhookDeliveryError({
      code: "webhook_destination_blocked",
      reason: "Webhook endpoint resolves to a private or reserved network address.",
      responseStatus: null,
      retryable: false,
    });
  }
}

export async function postWebhook(input: {
  claim: WebhookClaim;
  encryptionKey?: Buffer;
  fetch?: typeof fetch;
  now?: Date;
  resolve?: HostResolver;
  timeoutMs?: number;
}): Promise<number> {
  await assertDeliverableDestination(input.claim.url, input.resolve ?? resolveHost);
  const now = input.now ?? new Date();
  const timestamp = Math.floor(now.getTime() / 1000);
  const secret = decryptWebhookSigningSecret({
    context: {
      endpointId: input.claim.endpointId,
      orgId: input.claim.orgId,
    },
    encryptedSecret: input.claim.encryptedSecret,
    encryptionKey:
      input.encryptionKey ?? configuredWebhookEncryptionKey(),
  });
  const request = input.fetch ?? fetch;
  const response = await request(input.claim.url, {
    body: input.claim.body,
    headers: {
      "content-type": "application/json",
      "user-agent": "PaperBoy-Webhooks/1.0",
      "webhook-id": input.claim.eventId,
      "webhook-signature": signWebhook({
        body: input.claim.body,
        id: input.claim.eventId,
        secret,
        timestamp,
      }),
      "webhook-timestamp": String(timestamp),
    },
    method: "POST",
    redirect: "manual",
    signal: AbortSignal.timeout(input.timeoutMs ?? WEBHOOK_HTTP_TIMEOUT_MS),
  });
  await response.body?.cancel().catch(() => undefined);

  if (response.status >= 200 && response.status < 300) {
    return response.status;
  }

  throw httpFailure(response.status);
}

export async function processNextWebhook(input: {
  deliveryId?: string;
  encryptionKey?: Buffer;
  fetch?: typeof fetch;
  now?: () => Date;
  resolve?: HostResolver;
  sleep?: (delayMs: number) => Promise<void>;
  store: WebhookStore;
  workerId: string;
}): Promise<WebhookWorkerResult> {
  const now = input.now ?? (() => new Date());
  const claimedAt = now();
  if (!Number.isFinite(claimedAt.getTime())) {
    throw new RangeError("Webhook worker clock must return a valid date.");
  }
  const claim = await input.store.claim({
    ...(input.deliveryId ? { deliveryId: input.deliveryId } : {}),
    leaseExpiresAt: new Date(claimedAt.getTime() + DELIVERY_LEASE_MS),
    now: claimedAt,
    workerId: input.workerId,
  });

  if (!claim) {
    return { state: "idle" };
  }

  let responseStatus: number;
  try {
    // Only workers that vanished leave this many attempts, and they may have
    // delivered it. Trying for ever would post the same event for ever.
    if (claim.attemptCount > MAX_WEBHOOK_ATTEMPTS) {
      throw new WebhookDeliveryError({
        code: "webhook_delivery_unconfirmed",
        reason: `Nothing confirmed this event in ${MAX_WEBHOOK_ATTEMPTS} attempts. It may have been delivered.`,
        responseStatus: null,
        retryable: false,
      });
    }
    responseStatus = await postWebhook({
      claim,
      encryptionKey: input.encryptionKey,
      fetch: input.fetch,
      now: claimedAt,
      resolve: input.resolve,
    });
  } catch (error) {
    const failure = deliveryFailure(error);
    const failedAt = now();

    if (failure.retryable && claim.attemptCount < MAX_WEBHOOK_ATTEMPTS) {
      const updated = await input.store.markRetry({
        attemptCount: claim.attemptCount,
        code: failure.code,
        deliveryId: claim.id,
        nextAttemptAt: nextRetryAt(claim.attemptCount, failedAt, WEBHOOK_RETRY_DELAYS_MS),
        now: failedAt,
        reason: failure.reason,
        responseStatus: failure.responseStatus,
        workerId: input.workerId,
      });
      return {
        deliveryId: claim.id,
        state: updated ? "retry" : "lease-lost",
      };
    }

    const reason =
      failure.retryable && claim.attemptCount >= MAX_WEBHOOK_ATTEMPTS
        ? `Retry limit reached after ${claim.attemptCount} attempts. ${failure.reason}`
        : failure.reason;
    let truncatedReason = reason.slice(0, 1000);
    if (/[\ud800-\udbff]$/.test(truncatedReason)) {
      truncatedReason = truncatedReason.slice(0, -1);
    }
    const updated = await input.store.markFailed({
      attemptCount: claim.attemptCount,
      code: failure.code,
      deliveryId: claim.id,
      now: failedAt,
      reason: truncatedReason,
      responseStatus: failure.responseStatus,
      workerId: input.workerId,
    });
    return {
      deliveryId: claim.id,
      state: updated ? "failed" : "lease-lost",
    };
  }
  const receipt = {
    attemptCount: claim.attemptCount,
    deliveryId: claim.id,
    now: now(),
    responseStatus,
    workerId: input.workerId,
  };
  const updated = await recordAccepted({
    sleep: input.sleep,
    what: `webhook delivery ${claim.id}`,
    write: () => input.store.markDelivered(receipt),
  });
  return {
    deliveryId: claim.id,
    state: updated ? "delivered" : "lease-lost",
  };
}
