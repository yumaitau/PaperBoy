import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { installTestDatabase, type LocalDatabase } from "../src/db/local";
import {
  nextEventSequence,
  webhookDeliveries,
  webhookEndpoints,
} from "../src/db/schema";
import {
  attachmentStorageKey,
  createConfiguredAttachmentStore,
  createLocalAttachmentStore,
  type R2BucketLike,
} from "../src/lib/attachment-storage";
import { receiveInboundEmail } from "../src/lib/inbound";
import {
  flushJobDispatches,
  requestMessageJob,
  runWithExecutionContext,
  setJobQueueProducer,
  waitUntilBackground,
  type JobMessage,
} from "../src/lib/job-queue";
import { cancelEmail } from "../src/lib/message-lifecycle";
import { queueEmail } from "../src/lib/messages";
import { postgresWorkerStore } from "../src/lib/postgres-worker-store";
import {
  getWebhookEvent,
  listWebhookEvents,
  replayWebhookEvent,
} from "../src/lib/webhooks";
import { seedMember, seedOrg } from "./helpers/d1-seed";

let local: LocalDatabase;
let sent: JobMessage[];

beforeEach(() => {
  local = installTestDatabase();
  sent = [];
  setJobQueueProducer({
    send: async (body) => {
      sent.push(body);
    },
  });
});

afterEach(async () => {
  await flushJobDispatches();
  setJobQueueProducer(null);
  local.close();
});

test("nextEventSequence is strictly monotonic across rapid same-millisecond calls", () => {
  let previous = nextEventSequence();
  for (let i = 0; i < 2_500; i += 1) {
    const current = nextEventSequence();
    expect(current).toBeGreaterThan(previous);
    previous = current;
  }
});

test("runWithExecutionContext isolates concurrent waitUntil registrations", async () => {
  const ctxAPromises: Promise<unknown>[] = [];
  const ctxBPromises: Promise<unknown>[] = [];
  const ctxA = {
    passThroughOnException() {},
    props: {},
    waitUntil(p: Promise<unknown>) {
      ctxAPromises.push(p);
    },
  } as unknown as ExecutionContext;
  const ctxB = {
    passThroughOnException() {},
    props: {},
    waitUntil(p: Promise<unknown>) {
      ctxBPromises.push(p);
    },
  } as unknown as ExecutionContext;

  const idA = crypto.randomUUID();
  const idB = crypto.randomUUID();
  await Promise.all([
    runWithExecutionContext(ctxA, async () => {
      await new Promise((r) => setTimeout(r, 15));
      requestMessageJob({ attemptCount: 0, messageId: idA, runAt: new Date() });
    }),
    runWithExecutionContext(ctxB, async () => {
      await new Promise((r) => setTimeout(r, 5));
      requestMessageJob({ attemptCount: 0, messageId: idB, runAt: new Date() });
    }),
  ]);
  expect(ctxAPromises).toHaveLength(1);
  expect(ctxBPromises).toHaveLength(1);
  await Promise.all([...ctxAPromises, ...ctxBPromises]);
  expect(sent).toHaveLength(2);
});

test("a job finishes without waiting for work another request began", async () => {
  const ctx = { waitUntil() {} } as unknown as ExecutionContext;
  let finishRequest = () => {};
  // A request on the same isolate whose background work is still running.
  const request = runWithExecutionContext(ctx, async () => {
    waitUntilBackground(new Promise<void>((resolve) => (finishRequest = resolve)));
    await flushJobDispatches();
    return "request";
  });

  const messageId = crypto.randomUUID();
  const job = runWithExecutionContext(ctx, async () => {
    requestMessageJob({ attemptCount: 0, messageId, runAt: new Date() });
    await flushJobDispatches();
    return "job";
  });

  expect(await Promise.race([request, job])).toBe("job");
  // The job still waited for its own dispatch.
  expect(sent).toEqual([{ kind: "message", messageId }]);
  finishRequest();
  expect(await request).toBe("request");
});

test("queueEmail handles 50 unique recipients without exceeding D1's 100-parameter limit", async () => {
  const orgId = await seedOrg(local.db, "Fifty recipients");
  const actorUserId = await seedMember(local.db, [orgId], "owner");
  const recipients = Array.from(
    { length: 50 },
    (_, i) => `reader-${i}@example.net`,
  );

  const queued = await queueEmail({
    payload: {
      from: "news@example.com",
      subject: "Max recipients",
      text: "Hello everyone",
      to: recipients,
    },
    principal: {
      actorUserId,
      apiKeyId: null,
      environment: "test",
      orgId,
      scopes: null,
    },
  });
  await flushJobDispatches();

  expect(queued.status).toBe("queued");
  expect(sent.some((job) => job.kind === "message" && job.messageId === queued.id)).toBe(true);
});

test("outbound events and webhook replays immediately dispatch webhook queue jobs", async () => {
  const orgId = await seedOrg(local.db, "Immediate webhooks");
  const actorUserId = await seedMember(local.db, [orgId], "owner");
  const [endpoint] = await local.db
    .insert(webhookEndpoints)
    .values({
      encryptedSecret: "integration-only-secret-placeholder-32",
      orgId,
      url: "https://hooks.example.com/events",
    })
    .returning();

  const principal = {
    actorUserId,
    apiKeyId: crypto.randomUUID(),
    environment: "test" as const,
    orgId,
    scopes: null,
  };

  // 1. Queued message fans out and dispatches a webhook job immediately.
  const queued = await queueEmail({
    payload: {
      from: "news@example.com",
      scheduled_at: new Date(Date.now() + 60 * 60_000).toISOString(),
      subject: "Webhook dispatch",
      text: "Hello",
      to: ["reader@example.net"],
    },
    principal: { ...principal, apiKeyId: null },
  });
  await flushJobDispatches();
  const webhookJobsAfterQueue = sent.filter((job) => job.kind === "webhook");
  expect(webhookJobsAfterQueue).toHaveLength(2); // queued + scheduled

  // 2. Cancelling dispatches a webhook job for email.cancelled.
  sent = [];
  await cancelEmail({
    messageId: queued.id,
    principal,
  });
  await flushJobDispatches();
  expect(sent.filter((job) => job.kind === "webhook")).toHaveLength(1);

  // 3. Delivering a message dispatches a webhook job for email.delivered.
  const immediate = await queueEmail({
    payload: {
      from: "news@example.com",
      subject: "Deliver me",
      text: "Hi",
      to: ["reader@example.net"],
    },
    principal: { ...principal, apiKeyId: null },
  });
  await flushJobDispatches();
  sent = [];
  const now = new Date();
  const claim = await postgresWorkerStore.claim({
    deliveryModes: ["test-sink"],
    leaseExpiresAt: new Date(now.getTime() + 60_000),
    messageId: immediate.id,
    now,
    workerId: "dispatch-worker",
  });
  expect(claim?.id).toBe(immediate.id);
  expect(
    await postgresWorkerStore.markSent({
      attemptCount: claim!.attemptCount,
      messageId: immediate.id,
      now: new Date(now.getTime() + 100),
      providerMessageId: null,
      workerId: "dispatch-worker",
    }),
  ).toBe(true);
  await flushJobDispatches();
  expect(sent.filter((job) => job.kind === "webhook")).toHaveLength(1);

  // 4. Inbound webhook delivery reports eventType "received" and replays dispatch immediately.
  const inbound = await receiveInboundEmail({
    payload: {
      from: "sender@example.org",
      subject: "Inbound",
      text: "Hello",
      to: ["reply@example.com"],
    },
    principal: { environment: "test", orgId },
  });
  await flushJobDispatches();
  expect("discarded" in inbound).toBe(false);
  const events = await listWebhookEvents({
    actorUserId,
    orgId,
    webhookId: endpoint.id,
  });
  const inboundDelivery = events.find((event) => event.eventType === "received");
  expect(inboundDelivery).toBeDefined();

  const fetched = await getWebhookEvent({
    actorUserId,
    eventId: inboundDelivery!.id,
    orgId,
    webhookId: endpoint.id,
  });
  expect(fetched.eventType).toBe("received");

  await local.db
    .update(webhookDeliveries)
    .set({
      failedAt: new Date(),
      failureReason: "Endpoint returned 500.",
      status: "failed",
    })
    .where(eq(webhookDeliveries.id, inboundDelivery!.id));

  sent = [];
  const replayed = await replayWebhookEvent({
    actorUserId,
    eventId: inboundDelivery!.id,
    orgId,
    webhookId: endpoint.id,
  });
  await flushJobDispatches();
  expect(replayed.status).toBe("queued");
  expect(replayed.eventType).toBe("received");
  expect(sent).toEqual([{ deliveryId: inboundDelivery!.id, kind: "webhook" }]);
});

test("local attachment store enforces size bounds and R2 honours S3 prefix fallback", async () => {
  const dir = mkdtempSync(join(tmpdir(), "paperboy-attach-"));
  try {
    const store = createLocalAttachmentStore(dir);
    const key = attachmentStorageKey({
      attachmentId: crypto.randomUUID(),
      messageId: crypto.randomUUID(),
      orgId: crypto.randomUUID(),
    });
    await expect(
      store.put({ content: Buffer.alloc(10 * 1024 * 1024 + 1), storageKey: key }),
    ).rejects.toMatchObject({ code: "INTEGRITY_FAILED" });

    // Oversize file on disk is rejected before being read into memory.
    const fullPath = join(dir, key);
    mkdirSync(join(fullPath, ".."), { recursive: true });
    writeFileSync(fullPath, Buffer.alloc(10 * 1024 * 1024 + 1));
    await expect(store.read(key)).rejects.toMatchObject({
      code: "INTEGRITY_FAILED",
    });
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }

  const keys: string[] = [];
  const bucket: R2BucketLike = {
    delete: async () => {},
    get: async () => null,
    put: async (key) => {
      keys.push(key);
      return { key };
    },
  };
  const previousEnv = (globalThis as { __PAPERBOY_ENV__?: unknown }).__PAPERBOY_ENV__;
  (globalThis as { __PAPERBOY_ENV__?: unknown }).__PAPERBOY_ENV__ = {
    ATTACHMENTS: bucket,
  };
  try {
    const configured = createConfiguredAttachmentStore({
      PAPERBOY_ATTACHMENT_S3_PREFIX: "custom-prefix",
      PAPERBOY_ATTACHMENT_STORAGE_DRIVER: "r2",
    });
    const storageKey = attachmentStorageKey({
      attachmentId: crypto.randomUUID(),
      messageId: crypto.randomUUID(),
      orgId: crypto.randomUUID(),
    });
    await configured.put({ content: Buffer.from("ok"), storageKey });
    expect(keys).toEqual([`custom-prefix/${storageKey}`]);
  } finally {
    (globalThis as { __PAPERBOY_ENV__?: unknown }).__PAPERBOY_ENV__ = previousEnv;
  }
});

test("dispatchQueuedOrganizationMessages reports undispatched remaining count accurately", async () => {
  const { dispatchQueuedOrganizationMessages } = await import(
    "../src/lib/queued-delivery"
  );
  const orgId = await seedOrg(local.db, "Queued dispatch counts");
  const actorUserId = await seedMember(local.db, [orgId], "owner");
  const principal = {
    actorUserId,
    apiKeyId: null,
    environment: "test" as const,
    orgId,
    scopes: null,
  };

  for (let i = 0; i < 3; i += 1) {
    await queueEmail({
      payload: {
        from: "news@example.com",
        subject: `Due ${i}`,
        text: "Hello",
        to: [`reader-${i}@example.net`],
      },
      principal,
    });
  }
  await queueEmail({
    payload: {
      from: "news@example.com",
      scheduled_at: new Date(Date.now() + 60 * 60_000).toISOString(),
      subject: "Future scheduled",
      text: "Later",
      to: ["future@example.net"],
    },
    principal,
  });
  await flushJobDispatches();

  const dispatchedIds: string[] = [];
  const firstBatch = await dispatchQueuedOrganizationMessages({
    enqueue: async (messageId) => {
      dispatchedIds.push(messageId);
    },
    limit: 2,
    orgId,
  });
  expect(firstBatch).toEqual({ dispatched: 2, remaining: 1 });
  expect(dispatchedIds).toHaveLength(2);

  const allDue = await dispatchQueuedOrganizationMessages({
    enqueue: async () => {},
    limit: 25,
    orgId,
  });
  expect(allDue).toEqual({ dispatched: 3, remaining: 0 });
});

test("reconcilePendingJobs batches queue sends with sendBatch and runJob ignores malformed payloads", async () => {
  const { reconcilePendingJobs } = await import("../src/lib/job-queue");
  const { runJob } = await import("../worker/jobs");
  const orgId = await seedOrg(local.db, "Reconcile sendBatch");
  const actorUserId = await seedMember(local.db, [orgId], "owner");
  const principal = {
    actorUserId,
    apiKeyId: null,
    environment: "test" as const,
    orgId,
    scopes: null,
  };

  for (let i = 0; i < 3; i += 1) {
    await queueEmail({
      payload: {
        from: "news@example.com",
        subject: `Batch ${i}`,
        text: "Hello",
        to: [`batch-${i}@example.net`],
      },
      principal,
    });
  }
  await flushJobDispatches();

  const batches: Array<Array<{ body: JobMessage; delaySeconds?: number }>> = [];
  let singleCalls = 0;
  setJobQueueProducer({
    send: async () => {
      singleCalls += 1;
    },
    sendBatch: async (items) => {
      batches.push(items);
    },
  });

  const summary = await reconcilePendingJobs();
  expect(summary.messages).toBe(3);
  expect(singleCalls).toBe(0);
  expect(batches).toHaveLength(1);
  expect(batches[0]).toHaveLength(3);

  // Malformed queue message payloads should no-op instead of throwing TypeError.
  await expect(runJob(null as unknown as JobMessage)).resolves.toBeUndefined();
});
