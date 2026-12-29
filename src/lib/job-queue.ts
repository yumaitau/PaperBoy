import { AsyncLocalStorage } from "node:async_hooks";
import { and, asc, eq, exists, inArray, lte, or, sql } from "drizzle-orm";
import { db } from "@/db";
import { broadcastRecipients, broadcasts, messages, webhookDeliveries, webhookEndpoints } from "@/db/schema";
import { jsonChunks, jsonValuesChunk, type BatchStatement } from "@/lib/d1-bulk";

/**
 * Job dispatch on Cloudflare Queues (binding `JOBS`).
 *
 * Postgres-era BullMQ semantics are kept: D1 rows remain the source of truth,
 * a queue message is only a wake-up hint, and the per-row claim/lease guards
 * in the worker stores make duplicate or stale messages harmless. A per-minute
 * Cron Trigger runs `reconcilePendingJobs`, which re-dispatches anything due
 * (including work scheduled beyond the 24 h Queues delay cap).
 */

export const JOB_QUEUE_NAMES = {
  broadcasts: "broadcasts",
  maintenance: "maintenance",
  messages: "messages",
  webhooks: "webhooks",
} as const;

export type BroadcastJobData = {
  broadcastId: string;
  orgId: string;
};

export type MaintenanceJobData = Record<string, never>;

export type MessageJobData = {
  /** An email of a broadcast, which other mail need not wait for. It has no attachments. */
  bulk?: true;
  messageId: string;
};

export type WebhookJobData = {
  deliveryId: string;
};

export type JobMessage =
  | ({ kind: "message" } & MessageJobData)
  | ({ kind: "broadcast" } & BroadcastJobData)
  | ({ kind: "webhook" } & WebhookJobData);

export type JobQueueBatchItem = {
  body: JobMessage;
  delaySeconds?: number;
};

export type JobQueueProducer = {
  send(body: JobMessage, options?: { delaySeconds?: number }): Promise<void>;
  sendBatch?(messages: JobQueueBatchItem[]): Promise<void>;
};

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export const DEFAULT_RECONCILE_LIMIT = 250;
/** Cloudflare Queues caps delaySeconds at 24 hours. */
export const MAX_QUEUE_DELAY_SECONDS = 24 * 60 * 60;
/** Cloudflare Queues caps sendBatch at 100 messages per call. */
const MAX_QUEUE_SEND_BATCH = 100;

let installedProducer: JobQueueProducer | null = null;

/** Install an explicit producer (tests, local scripts). `null` restores the binding. */
export function setJobQueueProducer(producer: JobQueueProducer | null): void {
  installedProducer = producer;
}

function bindingProducer(): JobQueueProducer | null {
  const env = (globalThis as { __PAPERBOY_ENV__?: { JOBS?: Queue<JobMessage> } })
    .__PAPERBOY_ENV__;
  const queue = env?.JOBS;
  if (!queue) return null;
  return {
    send: async (body, options) => {
      await queue.send(body, options);
    },
    ...(typeof queue.sendBatch === "function"
      ? {
          sendBatch: async (messages: JobQueueBatchItem[]) => {
            await queue.sendBatch(messages);
          },
        }
      : {}),
  };
}

function producer(): JobQueueProducer | null {
  return installedProducer ?? bindingProducer();
}

function requireUuid(value: string, field: string): void {
  if (!UUID_PATTERN.test(value)) {
    throw new Error(`${field} must be a UUID.`);
  }
}

function validRunAt(runAt: Date): Date {
  if (Number.isNaN(runAt.getTime())) {
    throw new Error("Job run time must be a valid date.");
  }
  return runAt;
}

/** Seconds until `runAt`, or null when it is beyond the queue delay cap (cron picks it up). */
export function queueDelaySeconds(
  runAt: Date,
  now = new Date(),
): number | null {
  if (Number.isNaN(now.getTime())) {
    throw new Error("Current time must be a valid date.");
  }
  const seconds = Math.max(
    0,
    Math.ceil((validRunAt(runAt).getTime() - now.getTime()) / 1000),
  );
  return seconds > MAX_QUEUE_DELAY_SECONDS ? null : seconds;
}

function reconcileLimit(
  environment: Readonly<Record<string, string | undefined>>,
): number {
  const raw = environment.PAPERBOY_JOB_RECONCILE_LIMIT;
  if (raw === undefined || /[\u0000-\u001f\u007f]/.test(raw)) {
    return DEFAULT_RECONCILE_LIMIT;
  }
  const trimmed = raw.trim();
  const parsed = /^\d+$/.test(trimmed) ? Number(trimmed) : Number.NaN;
  return Number.isSafeInteger(parsed) && parsed >= 1 && parsed <= 5_000
    ? parsed
    : DEFAULT_RECONCILE_LIMIT;
}

export function jobQueueConfigured(): boolean {
  return producer() !== null;
}

async function dispatch(body: JobMessage, runAt: Date): Promise<void> {
  const queue = producer();
  if (!queue) {
    throw new Error("PaperBoy job queue binding `JOBS` is unavailable.");
  }
  const delaySeconds = queueDelaySeconds(runAt);
  if (delaySeconds === null) return; // Beyond 24 h: the cron reconcile dispatches it later.
  await queue.send(body, delaySeconds > 0 ? { delaySeconds } : undefined);
}

async function dispatchBatch(
  entries: ReadonlyArray<{ body: JobMessage; runAt: Date }>,
  now = new Date(),
): Promise<void> {
  if (entries.length === 0) return;
  const queue = producer();
  if (!queue) {
    throw new Error("PaperBoy job queue binding `JOBS` is unavailable.");
  }
  const pending: JobQueueBatchItem[] = [];
  for (const entry of entries) {
    const delaySeconds = queueDelaySeconds(entry.runAt, now);
    if (delaySeconds === null) continue; // Beyond 24 h: the cron reconcile dispatches it later.
    pending.push(
      delaySeconds > 0
        ? { body: entry.body, delaySeconds }
        : { body: entry.body },
    );
  }
  if (pending.length === 0) return;

  for (let i = 0; i < pending.length; i += MAX_QUEUE_SEND_BATCH) {
    const chunk = pending.slice(i, i + MAX_QUEUE_SEND_BATCH);
    if (queue.sendBatch) {
      await queue.sendBatch(chunk);
    } else {
      await Promise.all(
        chunk.map((item) =>
          queue.send(
            item.body,
            item.delaySeconds !== undefined
              ? { delaySeconds: item.delaySeconds }
              : undefined,
          ),
        ),
      );
    }
  }
}

export async function enqueueMessageJob(input: {
  attemptCount: number;
  bulk?: boolean;
  messageId: string;
  runAt: Date;
}): Promise<void> {
  requireUuid(input.messageId, "Message ID");
  await dispatch(
    { kind: "message", messageId: input.messageId, ...(input.bulk ? { bulk: true as const } : {}) },
    input.runAt,
  );
}

/**
 * Queue messages cannot be withdrawn once sent. Cancellation is enforced by the
 * worker claim guard (a cancelled row is never claimed), so this is a no-op kept
 * for call-site compatibility.
 */
export async function removeMessageJob(input: {
  attemptCount: number;
  messageId: string;
  runAt: Date;
}): Promise<void> {
  requireUuid(input.messageId, "Message ID");
}

export async function enqueueBroadcastJob(input: {
  broadcastId: string;
  orgId: string;
  runAt: Date;
}): Promise<void> {
  requireUuid(input.broadcastId, "Broadcast ID");
  requireUuid(input.orgId, "Organization ID");
  await dispatch(
    { broadcastId: input.broadcastId, kind: "broadcast", orgId: input.orgId },
    input.runAt,
  );
}

export async function enqueueWebhookJob(input: {
  attemptCount: number;
  deliveryId: string;
  runAt: Date;
}): Promise<void> {
  requireUuid(input.deliveryId, "Webhook delivery ID");
  await dispatch({ deliveryId: input.deliveryId, kind: "webhook" }, input.runAt);
}

/**
 * One Worker invocation: its ExecutionContext and the background work it began.
 *
 * An isolate serves many invocations at once. Work must be tracked per
 * invocation, because a promise belongs to the request that created it: waiting
 * on another request's work can hang, and on a busy isolate a shared set might
 * never empty, so a queue job would never finish.
 */
type Invocation = {
  ctx: ExecutionContext | undefined;
  pending: Set<Promise<void>>;
};

const invocationStorage = new AsyncLocalStorage<Invocation>();

/** Work begun outside a Worker handler: local scripts and tests. */
const processInvocation: Invocation = { ctx: undefined, pending: new Set() };

/** Run a Worker handler with its ExecutionContext bound to the current async scope. */
export function runWithExecutionContext<T>(
  ctx: ExecutionContext,
  fn: () => T,
): T {
  return invocationStorage.run({ ctx, pending: new Set() }, fn);
}

function currentInvocation(): Invocation {
  return invocationStorage.getStore() ?? processInvocation;
}

/** Keep the invocation alive until `promise` settles, without delaying its response. */
function track(promise: Promise<void>): void {
  const { ctx, pending } = currentInvocation();
  let tracked: Promise<void>;
  const cleanup = () => {
    pending.delete(tracked);
  };
  tracked = promise.then(cleanup, cleanup);
  pending.add(tracked);
  ctx?.waitUntil(tracked);
}

/** Register best-effort post-response work with Workers ExecutionContext.waitUntil. */
export function waitUntilBackground(promise: Promise<void>): void {
  track(promise);
}

/** Await the current invocation's background work, including work it leads to. */
export async function flushJobDispatches(): Promise<void> {
  const { pending } = currentInvocation();
  while (pending.size > 0) {
    await Promise.allSettled([...pending]);
  }
}

export function requestMessageJob(input: {
  attemptCount: number;
  bulk?: boolean;
  messageId: string;
  runAt: Date;
}): void {
  if (!jobQueueConfigured()) return;
  track(
    enqueueMessageJob(input).catch(() => {
      console.error(
        `PaperBoy could not dispatch message job ${input.messageId}; the cron reconcile will retry it.`,
      );
    }),
  );
}

export function requestBroadcastJob(input: {
  broadcastId: string;
  orgId: string;
  runAt: Date;
}): void {
  if (!jobQueueConfigured()) return;
  track(
    enqueueBroadcastJob(input).catch(() => {
      console.error(
        `PaperBoy could not dispatch broadcast job ${input.broadcastId}; the cron reconcile will retry it.`,
      );
    }),
  );
}

export function requestWebhookJob(input: {
  attemptCount: number;
  deliveryId: string;
  runAt: Date;
}): void {
  if (!jobQueueConfigured()) return;
  track(
    enqueueWebhookJob(input).catch(() => {
      console.error(
        `PaperBoy could not dispatch webhook job ${input.deliveryId}; the cron reconcile will retry it.`,
      );
    }),
  );
}

/** Dispatch many deliveries that are due now, in as few queue calls as possible. */
export function requestWebhookJobs(deliveryIds: readonly string[]): void {
  if (!jobQueueConfigured() || deliveryIds.length === 0) return;
  const now = new Date();
  track(
    dispatchBatch(
      deliveryIds.map((deliveryId) => ({
        body: { deliveryId, kind: "webhook" as const },
        runAt: now,
      })),
      now,
    ).catch(() => {
      console.error(
        `PaperBoy could not dispatch ${deliveryIds.length} webhook jobs; the cron reconcile will retry them.`,
      );
    }),
  );
}

export function requestPendingWebhook(deliveryId: string): void {
  if (!jobQueueConfigured()) return;
  track(
    enqueuePendingWebhook(deliveryId).catch(() => {
      console.error(
        `PaperBoy could not dispatch webhook job ${deliveryId}; the cron reconcile will retry it.`,
      );
    }),
  );
}

/**
 * Dispatch queued webhook deliveries fanned out from newly committed events.
 * Uses waitUntil / flushJobDispatches so responses do not block on queue I/O,
 * and skips the DB query entirely when no queue producer is configured.
 */
export function requestEventWebhookJobs(eventIds: readonly string[]): void {
  if (!jobQueueConfigured() || eventIds.length === 0) return;
  const uniqueIds = [...new Set(eventIds)].filter((id) => UUID_PATTERN.test(id));
  if (uniqueIds.length === 0) return;
  track(
    (async () => {
      const idChunks = jsonChunks(uniqueIds);
      const queries: BatchStatement[] = idChunks.map((chunk) =>
        db
          .select({
            id: webhookDeliveries.id,
            nextAttemptAt: webhookDeliveries.nextAttemptAt,
          })
          .from(webhookDeliveries)
          .where(
            and(
              eq(webhookDeliveries.status, "queued"),
              inArray(webhookDeliveries.eventId, jsonValuesChunk(chunk)),
              exists(
                db
                  .select({ one: sql`1` })
                  .from(webhookEndpoints)
                  .where(
                    and(
                      eq(webhookEndpoints.id, webhookDeliveries.endpointId),
                      eq(webhookEndpoints.enabled, true),
                    ),
                  ),
              ),
            ),
          ),
      );
      const batched = (await db.batch(
        queries as [BatchStatement, ...BatchStatement[]],
      )) as Array<Array<{ id: string; nextAttemptAt: Date }>>;
      const rows = batched.flat();
      await dispatchBatch(
        rows.map((row) => {
          requireUuid(row.id, "Webhook delivery ID");
          return {
            body: { deliveryId: row.id, kind: "webhook" as const },
            runAt: row.nextAttemptAt,
          };
        }),
      );
    })().catch(() => {
      console.error(
        "PaperBoy could not dispatch event webhook jobs; the cron reconcile will retry them.",
      );
    }),
  );
}

/** In a query on messages alone, whose columns drizzle does not name in full. */
const isOfBroadcast = sql<number>`exists (select 1 from ${broadcastRecipients}
  where ${broadcastRecipients.messageId} = ${sql.raw('"messages"."id"')})`;

export async function enqueuePendingMessage(messageId: string): Promise<void> {
  requireUuid(messageId, "Message ID");
  const now = new Date();
  const [message] = await db
    .select({
      attemptCount: messages.attemptCount,
      bulk: isOfBroadcast,
      leaseExpiresAt: messages.leaseExpiresAt,
      nextAttemptAt: messages.nextAttemptAt,
      status: messages.status,
    })
    .from(messages)
    .where(eq(messages.id, messageId))
    .limit(1);

  if (!message) return;
  const runAt =
    message.status === "queued"
      ? message.nextAttemptAt
      : message.status === "sending" &&
          message.leaseExpiresAt &&
          message.leaseExpiresAt <= now
        ? message.leaseExpiresAt
        : null;
  if (!runAt) return;
  await enqueueMessageJob({
    attemptCount: message.attemptCount,
    bulk: Boolean(message.bulk),
    messageId,
    runAt,
  });
}

export async function enqueuePendingWebhook(deliveryId: string): Promise<void> {
  requireUuid(deliveryId, "Webhook delivery ID");
  const now = new Date();
  const [delivery] = await db
    .select({
      attemptCount: webhookDeliveries.attemptCount,
      leaseExpiresAt: webhookDeliveries.leaseExpiresAt,
      nextAttemptAt: webhookDeliveries.nextAttemptAt,
      status: webhookDeliveries.status,
    })
    .from(webhookDeliveries)
    .where(
      and(
        eq(webhookDeliveries.id, deliveryId),
        exists(
          db
            .select({ one: sql`1` })
            .from(webhookEndpoints)
            .where(
              and(
                eq(webhookEndpoints.id, webhookDeliveries.endpointId),
                eq(webhookEndpoints.enabled, true),
              ),
            ),
        ),
      ),
    )
    .limit(1);

  if (!delivery) return;
  const runAt =
    delivery.status === "queued"
      ? delivery.nextAttemptAt
      : delivery.status === "sending" &&
          delivery.leaseExpiresAt &&
          delivery.leaseExpiresAt <= now
        ? delivery.leaseExpiresAt
        : null;
  if (!runAt) return;
  await enqueueWebhookJob({
    attemptCount: delivery.attemptCount,
    deliveryId,
    runAt,
  });
}

/**
 * Re-dispatch due or soon-due work. Only rows due within the queue delay cap are
 * sent; later rows are left for a future cron tick. Runs every minute.
 */
export async function reconcilePendingJobs(
  environment: Readonly<Record<string, string | undefined>> = process.env,
): Promise<{ broadcasts: number; messages: number; webhooks: number }> {
  const now = new Date();
  // Only dispatch what is due before the next couple of ticks; anything later
  // will be picked up by a subsequent reconcile, avoiding duplicate hints.
  const horizon = new Date(now.getTime() + 2 * 60_000);
  const limit = reconcileLimit(environment);
  const [messageRows, broadcastRows, webhookRows] = await db.batch([
    db
      .select({
        attemptCount: messages.attemptCount,
        bulk: isOfBroadcast,
        id: messages.id,
        leaseExpiresAt: messages.leaseExpiresAt,
        nextAttemptAt: messages.nextAttemptAt,
        status: messages.status,
      })
      .from(messages)
      .where(
        or(
          and(
            eq(messages.status, "queued"),
            lte(messages.nextAttemptAt, horizon),
          ),
          and(
            eq(messages.status, "sending"),
            lte(messages.leaseExpiresAt, now),
          ),
        ),
      )
      .orderBy(asc(messages.nextAttemptAt), asc(messages.createdAt))
      .limit(limit),
    db
      .select({
        id: broadcasts.id,
        orgId: broadcasts.orgId,
        scheduledFor: broadcasts.scheduledFor,
        status: broadcasts.status,
      })
      .from(broadcasts)
      .where(
        or(
          eq(broadcasts.status, "running"),
          and(
            eq(broadcasts.status, "scheduled"),
            lte(broadcasts.scheduledFor, horizon),
          ),
        ),
      )
      .orderBy(
        sql`${broadcasts.scheduledFor} asc nulls first`,
        asc(broadcasts.createdAt),
      )
      .limit(limit),
    db
      .select({
        attemptCount: webhookDeliveries.attemptCount,
        id: webhookDeliveries.id,
        leaseExpiresAt: webhookDeliveries.leaseExpiresAt,
        nextAttemptAt: webhookDeliveries.nextAttemptAt,
        status: webhookDeliveries.status,
      })
      .from(webhookDeliveries)
      .where(
        and(
          or(
            and(
              eq(webhookDeliveries.status, "queued"),
              lte(webhookDeliveries.nextAttemptAt, horizon),
            ),
            and(
              eq(webhookDeliveries.status, "sending"),
              lte(webhookDeliveries.leaseExpiresAt, now),
            ),
          ),
          exists(
            db
              .select({ one: sql`1` })
              .from(webhookEndpoints)
              .where(
                and(
                  eq(webhookEndpoints.id, webhookDeliveries.endpointId),
                  eq(webhookEndpoints.enabled, true),
                ),
              ),
          ),
        ),
      )
      .orderBy(
        asc(webhookDeliveries.nextAttemptAt),
        asc(webhookDeliveries.createdAt),
      )
      .limit(limit),
  ]);

  await dispatchBatch(
    [
      ...messageRows.map((message) => {
        requireUuid(message.id, "Message ID");
        return {
          body: {
            kind: "message" as const,
            messageId: message.id,
            ...(message.bulk ? { bulk: true as const } : {}),
          },
          runAt:
            message.status === "sending" && message.leaseExpiresAt
              ? message.leaseExpiresAt
              : message.nextAttemptAt,
        };
      }),
      ...broadcastRows.map((broadcast) => {
        requireUuid(broadcast.id, "Broadcast ID");
        requireUuid(broadcast.orgId, "Organization ID");
        return {
          body: {
            broadcastId: broadcast.id,
            kind: "broadcast" as const,
            orgId: broadcast.orgId,
          },
          runAt:
            broadcast.status === "scheduled" && broadcast.scheduledFor
              ? broadcast.scheduledFor
              : now,
        };
      }),
      ...webhookRows.map((delivery) => {
        requireUuid(delivery.id, "Webhook delivery ID");
        return {
          body: { deliveryId: delivery.id, kind: "webhook" as const },
          runAt:
            delivery.status === "sending" && delivery.leaseExpiresAt
              ? delivery.leaseExpiresAt
              : delivery.nextAttemptAt,
        };
      }),
    ],
    now,
  );

  return {
    broadcasts: broadcastRows.length,
    messages: messageRows.length,
    webhooks: webhookRows.length,
  };
}
