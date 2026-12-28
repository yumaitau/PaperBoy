import {
  DeliveryProviderError,
  type DeliveryAttachment,
} from "@/lib/email-delivery";
import type { MessageDeliveryMode } from "@/lib/email-core";
import { deliveredText } from "@/lib/html-to-text";
import {
  defineOutboundProviderAdapter,
  type OutboundDeliveryMessage,
  type OutboundProvider,
  type OutboundProviderAdapter,
  type OutboundSendResult,
} from "@/lib/outbound-provider-core";

export const DELIVERY_LEASE_MS = 5 * 60 * 1000;
export const MAX_DELIVERY_ATTEMPTS = 5;
export const RETRY_DELAYS_MS = [
  60 * 1000,
  5 * 60 * 1000,
  30 * 60 * 1000,
  2 * 60 * 60 * 1000,
] as const;

export type WorkerClaim = Omit<OutboundDeliveryMessage, "attachments">;

export type WorkerDeliveryMessage = OutboundDeliveryMessage;

export type OutboundAdapter = {
  name: string;
  send: (
    message: WorkerDeliveryMessage,
  ) => Promise<OutboundSendResult | void>;
};

/** Why an email that was queued must not go out after all. */
export type DeliveryRefusal = "broadcast-cancelled" | { suppressed: string };

export type WorkerStore = {
  claim: (input: {
    deliveryModes: MessageDeliveryMode[];
    leaseExpiresAt: Date;
    messageId?: string;
    now: Date;
    workerId: string;
  }) => Promise<(WorkerClaim & { refusal?: DeliveryRefusal | null }) | null>;
  loadAttachments: (messageId: string) => Promise<DeliveryAttachment[]>;
  markCancelled: (input: {
    attemptCount: number;
    messageId: string;
    now: Date;
    workerId: string;
  }) => Promise<boolean>;
  markFailed: (input: {
    attemptCount: number;
    code: string;
    messageId: string;
    now: Date;
    reason: string;
    workerId: string;
  }) => Promise<boolean>;
  markRetry: (input: {
    attemptCount: number;
    code: string;
    consumeAttempt: boolean;
    messageId: string;
    nextAttemptAt: Date;
    now: Date;
    reason: string;
    workerId: string;
  }) => Promise<boolean>;
  markSent: (input: {
    attemptCount: number;
    messageId: string;
    now: Date;
    providerMessageId: string | null;
    workerId: string;
    /** Change the message alone. */
    withoutEvent?: boolean;
  }) => Promise<boolean>;
};

export type WorkerResult =
  | { state: "idle" }
  | {
      messageId: string;
      state: "cancelled" | "failed" | "lease-lost" | "retry" | "sent";
    };

type DeliveryFailure = {
  code: string;
  consumeAttempt: boolean;
  reason: string;
  retryAt: Date | null;
  retryable: boolean;
};

function safeCode(value: string): string {
  const normalized = value
    .toLowerCase()
    .replace(/[^a-z0-9_:-]+/g, "_")
    .slice(0, 128);
  return /^[a-z0-9]/.test(normalized) ? normalized : "delivery_error";
}

function safeReason(value: string): string {
  const normalized = value
    .toWellFormed()
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .trim();
  let truncated = (normalized || "Outbound adapter failed.").slice(0, 1000);
  if (/[\ud800-\udbff]$/.test(truncated)) {
    truncated = truncated.slice(0, -1);
  }
  return truncated.trimEnd() || "Outbound adapter failed.";
}

function safeProviderMessageId(
  value: string | null | undefined,
): string | null {
  if (typeof value !== "string") return null;
  const normalized = value
    .toWellFormed()
    .replace(/[\u0000-\u001f\u007f]+/g, "")
    .trim();
  if (!normalized) return null;
  let truncated = normalized.slice(0, 512);
  if (/[\ud800-\udbff]$/.test(truncated)) {
    truncated = truncated.slice(0, -1);
  }
  return truncated || null;
}

export class OutboundDeliveryError extends Error {
  readonly code: string;
  readonly consumeAttempt: boolean;
  readonly reason: string;
  readonly retryAt: Date | null;
  readonly retryable: boolean;

  constructor(input: {
    code: string;
    consumeAttempt?: boolean;
    reason: string;
    retryAt?: Date;
    retryable: boolean;
  }) {
    super(input.code);
    this.name = "OutboundDeliveryError";
    this.code = safeCode(input.code);
    this.consumeAttempt = input.consumeAttempt ?? true;
    this.reason = safeReason(input.reason);
    this.retryAt =
      input.retryAt && Number.isFinite(input.retryAt.getTime())
        ? new Date(input.retryAt)
        : null;
    this.retryable = input.retryable;
  }
}

export function httpDeliveryError(status: number): OutboundDeliveryError {
  const valid = Number.isInteger(status) && status >= 400 && status <= 599;
  const code = valid ? status : 500;
  return new OutboundDeliveryError({
    code: `http_${code}`,
    reason: `Outbound HTTP provider returned ${code}.`,
    retryable: code === 408 || code === 429 || code >= 500,
  });
}

export function smtpDeliveryError(status: number): OutboundDeliveryError {
  const valid = Number.isInteger(status) && status >= 400 && status <= 599;
  const code = valid ? status : 451;
  return new OutboundDeliveryError({
    code: `smtp_${code}`,
    reason: `SMTP server returned ${code}.`,
    retryable: code >= 400 && code < 500,
  });
}

function deliveryFailure(error: unknown): DeliveryFailure {
  if (error instanceof OutboundDeliveryError) {
    return {
      code: error.code,
      consumeAttempt: error.consumeAttempt,
      reason: error.reason,
      retryAt: error.retryAt,
      retryable: error.retryable,
    };
  }

  if (error instanceof DeliveryProviderError) {
    return error.code === "TOO_MANY_RECIPIENTS"
      ? {
          code: "too_many_recipients",
          consumeAttempt: true,
          reason: "Outbound provider rejected the recipient count.",
          retryAt: null,
          retryable: false,
        }
      : {
          code: "message_too_large",
          consumeAttempt: true,
          reason: "Outbound provider rejected the message size.",
          retryAt: null,
          retryable: false,
        };
  }

  return {
    code: "delivery_error",
    consumeAttempt: true,
    reason: "Outbound adapter failed.",
    retryAt: null,
    retryable: true,
  };
}

export function nextRetryAt(
  attemptCount: number,
  now: Date,
  delays: readonly number[] = RETRY_DELAYS_MS,
): Date {
  if (!Number.isFinite(now.getTime())) {
    throw new RangeError("Retry base time must be a valid date.");
  }
  const safeAttempt = Number.isFinite(attemptCount)
    ? Math.floor(attemptCount)
    : 1;
  const index = Math.max(
    0,
    Math.min(safeAttempt - 1, delays.length - 1),
  );
  return new Date(now.getTime() + delays[index]!);
}

export const testSinkAdapter: OutboundProviderAdapter =
  defineOutboundProviderAdapter({
    capabilities: { batch: false, events: false, scheduling: false },
    provider: "test-sink",
    async mapEvent() {
      return [];
    },
    async send(message) {
      if (
        message.deliveryMode !== "test-sink" ||
        message.provider !== "test-sink"
      ) {
        throw new OutboundDeliveryError({
          code: "adapter_unavailable",
          reason: "No live outbound adapter is configured.",
          retryable: false,
        });
      }
      return { providerMessageId: null };
    },
    async testConnection() {
      return null;
    },
  });

export function routeOutboundProviders(
  adapters: Readonly<Partial<Record<OutboundProvider, OutboundAdapter>>>,
): OutboundAdapter {
  return {
    name: "outbound-provider-router",
    async send(message) {
      const adapter = Object.hasOwn(adapters, message.provider)
        ? adapters[message.provider]
        : undefined;

      if (!adapter) {
        throw new OutboundDeliveryError({
          code: "adapter_unavailable",
          reason: "No outbound adapter is configured for the selected provider.",
          retryable: false,
        });
      }

      return adapter.send(message);
    },
  };
}

export const routeOutboundAdapters = routeOutboundProviders;

const RECORD_DELAYS_MS = [200, 1_000, 3_000, 8_000];

function wait(delayMs: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, delayMs));
}

/**
 * Record that a remote server accepted a delivery. A database fault here must
 * not reach the delivery failure path, which would deliver it again. `write`
 * must be safe to repeat, such as one that applies only while this worker still
 * holds the lease.
 */
export async function recordAccepted(input: {
  sleep?: (delayMs: number) => Promise<void>;
  what: string;
  write: () => Promise<boolean>;
  /**
   * Record no more than that it was accepted. A full database refuses new rows,
   * such as an event, but still changes the ones it has.
   */
  writeLess?: () => Promise<boolean>;
}): Promise<boolean> {
  const sleep = input.sleep ?? wait;
  for (const delayMs of RECORD_DELAYS_MS) {
    try {
      return await input.write();
    } catch {
      await sleep(delayMs * (0.75 + Math.random() / 2));
    }
  }
  try {
    return await input.write();
  } catch (error) {
    const written = await input.writeLess?.().catch(() => undefined);
    if (written !== undefined) {
      console.error(`PaperBoy recorded ${input.what} as accepted, but not the event for it.`);
      return written;
    }
    console.error(
      `PaperBoy could not record ${input.what} as accepted. It may be sent again when its lease ends.`,
    );
    throw error;
  }
}

export async function processNextMessage(input: {
  adapter: OutboundAdapter;
  deliveryModes: MessageDeliveryMode[];
  messageId?: string;
  now?: () => Date;
  sleep?: (delayMs: number) => Promise<void>;
  store: WorkerStore;
  workerId: string;
}): Promise<WorkerResult> {
  const now = input.now ?? (() => new Date());
  const claimedAt = now();
  if (!Number.isFinite(claimedAt.getTime())) {
    throw new RangeError("Worker clock must return a valid date.");
  }
  const claim = await input.store.claim({
    deliveryModes: input.deliveryModes,
    leaseExpiresAt: new Date(claimedAt.getTime() + DELIVERY_LEASE_MS),
    ...(input.messageId ? { messageId: input.messageId } : {}),
    now: claimedAt,
    workerId: input.workerId,
  });

  if (!claim) {
    return { state: "idle" };
  }

  if (claim.refusal === "broadcast-cancelled") {
    const updated = await input.store.markCancelled({
      attemptCount: claim.attemptCount,
      messageId: claim.id,
      now: now(),
      workerId: input.workerId,
    });
    return { messageId: claim.id, state: updated ? "cancelled" : "lease-lost" };
  }

  let delivery: Awaited<ReturnType<OutboundAdapter["send"]>>;
  try {
    // Only a worker that vanished leaves an email with this many attempts, and it
    // may have sent it. Trying for ever would mail the same person for ever.
    if (claim.attemptCount > MAX_DELIVERY_ATTEMPTS) {
      throw new OutboundDeliveryError({
        code: "delivery_unconfirmed",
        reason: `Nothing confirmed this email in ${MAX_DELIVERY_ATTEMPTS} attempts. It may have been delivered, so check before you send it again.`,
        retryable: false,
      });
    }
    if (claim.refusal) {
      throw new OutboundDeliveryError({
        code: "recipient_suppressed",
        reason: claim.refusal.suppressed,
        retryable: false,
      });
    }
    const attachments = await input.store.loadAttachments(claim.id);
    delivery = await input.adapter.send({
      ...claim,
      attachments,
      text: deliveredText(claim),
    });
  } catch (error) {
    const failure = deliveryFailure(error);
    const failedAt = now();

    if (
      failure.retryable &&
      (!failure.consumeAttempt || claim.attemptCount < MAX_DELIVERY_ATTEMPTS)
    ) {
      const updated = await input.store.markRetry({
        attemptCount: claim.attemptCount,
        code: failure.code,
        consumeAttempt: failure.consumeAttempt,
        messageId: claim.id,
        nextAttemptAt:
          failure.retryAt ?? nextRetryAt(claim.attemptCount, failedAt),
        now: failedAt,
        reason: failure.reason,
        workerId: input.workerId,
      });
      return {
        messageId: claim.id,
        state: updated ? "retry" : "lease-lost",
      };
    }

    const reason =
      failure.retryable && claim.attemptCount >= MAX_DELIVERY_ATTEMPTS
        ? safeReason(
            `Retry limit reached after ${claim.attemptCount} attempts. ${failure.reason}`,
          )
        : failure.reason;
    const updated = await input.store.markFailed({
      attemptCount: claim.attemptCount,
      code: failure.code,
      messageId: claim.id,
      now: failedAt,
      reason,
      workerId: input.workerId,
    });
    return {
      messageId: claim.id,
      state: updated ? "failed" : "lease-lost",
    };
  }
  const receipt = {
    attemptCount: claim.attemptCount,
    messageId: claim.id,
    now: now(),
    providerMessageId: safeProviderMessageId(delivery?.providerMessageId),
    workerId: input.workerId,
  };
  const updated = await recordAccepted({
    sleep: input.sleep,
    what: `message ${claim.id}`,
    write: () => input.store.markSent(receipt),
    writeLess: () => input.store.markSent({ ...receipt, withoutEvent: true }),
  });
  return {
    messageId: claim.id,
    state: updated ? "sent" : "lease-lost",
  };
}
