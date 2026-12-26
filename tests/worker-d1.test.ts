import { afterEach, beforeEach, test } from "bun:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { installTestDatabase, type LocalDatabase } from "../src/db/local";
import { events, messages, orgMembers, orgs, users } from "../src/db/schema";
import { recordMessageEvent } from "../src/lib/message-events";
import { getMessageDeliveryOverview } from "../src/lib/message-statuses";
import { postgresWorkerStore } from "../src/lib/postgres-worker-store";
import { paperBoyMcpDeliveryServices } from "../src/mcp/delivery-services";
import * as worker from "../src/lib/worker-core";

let local: LocalDatabase;
beforeEach(() => {
  local = installTestDatabase();
});
afterEach(() => local.close());

test("reclaims a message after a worker dies and stores terminal failure", async () => {
  const { db } = local;
  const orgId = randomUUID();
  const recoverableId = randomUUID();
  const failedId = randomUUID();
  const liveId = randomUUID();
  const userId = `worker-user-${randomUUID()}`;

  await db.insert(orgs).values({ id: orgId, name: "Worker integration" });
  await db.insert(users).values({
    email: `${randomUUID()}@example.com`,
    id: userId,
    name: "Worker operator",
    timezone: "Australia/Sydney",
  });
  await db.insert(orgMembers).values({
    orgId,
    role: "member",
    userId,
  });
  await db.insert(messages).values([
    {
      deliveryMode: "test-sink",
      environment: "test",
      from: "news@example.com",
      id: recoverableId,
      orgId,
      subject: "Recoverable",
      textBody: "Private body",
      to: ["reader@example.net"],
    },
    {
      deliveryMode: "live",
      environment: "live",
      from: "news@example.com",
      id: liveId,
      orgId,
      outboundProvider: "smtp",
      subject: "Live queue isolation",
      textBody: "Private live body",
      to: ["live-reader@example.net"],
    },
  ]);

  const claimedAt = new Date(Date.now() + 1_000);
  const leaseExpiresAt = new Date(
    claimedAt.getTime() + worker.DELIVERY_LEASE_MS,
  );
  const firstClaim = await postgresWorkerStore.claim({
    deliveryModes: ["test-sink"],
    leaseExpiresAt,
    now: claimedAt,
    workerId: "shared-worker-id",
  });

  assert.equal(firstClaim!.id, recoverableId);
  assert.equal(firstClaim!.attemptCount, 1);
  const [leased] = await db
    .select()
    .from(messages)
    .where(eq(messages.id, recoverableId));
  assert.equal(leased.status, "sending");
  assert.equal(leased.workerId, "shared-worker-id");

  const earlyClaim = await postgresWorkerStore.claim({
    deliveryModes: ["test-sink"],
    leaseExpiresAt: new Date(leaseExpiresAt.getTime() + 1_000),
    now: new Date(leaseExpiresAt.getTime() - 1),
    workerId: "shared-worker-id",
  });
  assert.equal(earlyClaim, null);

  const recoveredClaim = await postgresWorkerStore.claim({
    deliveryModes: ["test-sink"],
    leaseExpiresAt: new Date(
      leaseExpiresAt.getTime() + worker.DELIVERY_LEASE_MS,
    ),
    now: new Date(leaseExpiresAt.getTime() + 1),
    workerId: "shared-worker-id",
  });
  assert.equal(recoveredClaim!.id, recoverableId);
  assert.equal(recoveredClaim!.attemptCount, 2);
  assert.equal(
    await postgresWorkerStore.markSent({
      attemptCount: 1,
      messageId: recoverableId,
      now: new Date(leaseExpiresAt.getTime() + 2),
      providerMessageId: null,
      workerId: "shared-worker-id",
    }),
    false,
  );
  assert.equal(
    await postgresWorkerStore.markSent({
      attemptCount: 2,
      messageId: recoverableId,
      now: new Date(leaseExpiresAt.getTime() + 3),
      providerMessageId: "test-sink-proof",
      workerId: "shared-worker-id",
    }),
    true,
  );

  const [sent] = await db
    .select()
    .from(messages)
    .where(eq(messages.id, recoverableId));
  assert.equal(sent.status, "sent");
  assert.equal(sent.attemptCount, 2);
  assert.equal(sent.workerId, null);
  assert.equal(sent.leaseExpiresAt, null);
  assert.ok(sent.sentAt instanceof Date);
  assert.equal(sent.providerMessageId, "test-sink-proof");

  await db.insert(messages).values({
    deliveryMode: "test-sink",
    environment: "test",
    from: "news@example.com",
    id: failedId,
    orgId,
    subject: "Permanent failure",
    textBody: "Private body",
    to: ["reader@example.net"],
  });
  const failureAt = new Date(leaseExpiresAt.getTime() + 4);
  const failedResult = await worker.processNextMessage({
    adapter: {
      name: "fake-mta",
      async send() {
        throw worker.smtpDeliveryError(550);
      },
    },
    deliveryModes: ["test-sink"],
    now: () => failureAt,
    store: postgresWorkerStore,
    workerId: "failure-worker",
  });

  assert.deepEqual(failedResult, { messageId: failedId, state: "failed" });
  const [failed] = await db
    .select()
    .from(messages)
    .where(eq(messages.id, failedId));
  assert.equal(failed.status, "failed");
  assert.equal(failed.attemptCount, 1);
  assert.equal(failed.lastErrorCode, "smtp_550");
  assert.equal(failed.failureReason, "SMTP server returned 550.");
  assert.ok(failed.failedAt instanceof Date);

  const overview = await getMessageDeliveryOverview({
    actorUserId: userId,
    orgId,
  });
  assert.deepEqual(overview.counts, {
    cancelled: 0,
    failed: 1,
    queued: 1,
    sending: 0,
    sent: 1,
  });
  assert.deepEqual(
    new Set(overview.messages.map((record) => record.id)),
    new Set([recoverableId, failedId, liveId]),
  );
  assert.equal(overview.messages.every((record) => record.feedback === null), true);

  // The queue's status stays "sent" after a bounce, so the list says so beside it.
  const feedbackOf = async () =>
    (await getMessageDeliveryOverview({ actorUserId: userId, orgId })).messages.find(
      (record) => record.id === recoverableId,
    )?.feedback;
  await recordMessageEvent({ messageId: recoverableId, type: "bounced" });
  assert.equal(await feedbackOf(), "bounced");
  await recordMessageEvent({ messageId: recoverableId, type: "complained" });
  assert.equal(await feedbackOf(), "complained");

  const principal = {
    actorUserId: userId,
    apiKeyId: randomUUID(),
    environment: "test" as const,
    orgId,
    scopes: null,
  };
  const mcpRecord: any = await paperBoyMcpDeliveryServices.get(
    principal,
    failedId,
  );
  const mcpList: any[] = await paperBoyMcpDeliveryServices.list(principal, { limit: 10 });
  assert.equal(mcpRecord.failureReason, "SMTP server returned 550.");
  assert.deepEqual(
    new Set(mcpList.map((record) => record.id)),
    new Set([recoverableId, failedId]),
  );
  assert.equal(mcpList.some((record) => record.id === liveId), false);
  assert.equal(
    JSON.stringify(mcpRecord).includes("reader@example.net"),
    false,
  );
  assert.equal(JSON.stringify(mcpRecord).includes("Private body"), false);
});

test("stale worker same-millisecond markSent collision does not emit duplicate delivered events", async () => {
  const { db } = local;
  const orgId = randomUUID();
  const messageId = randomUUID();
  const t0 = new Date("2026-10-15T00:00:00.000Z");
  await db.insert(orgs).values({ id: orgId, name: "Same-ms delivery" });
  await db.insert(messages).values({
    createdAt: t0,
    deliveryMode: "test-sink",
    environment: "test",
    from: "news@example.com",
    id: messageId,
    nextAttemptAt: t0,
    orgId,
    subject: "Collision guard",
    textBody: "Body",
    to: ["reader@example.net"],
    updatedAt: t0,
  });

  const lease1 = new Date(t0.getTime() + worker.DELIVERY_LEASE_MS);
  const first = await postgresWorkerStore.claim({
    deliveryModes: ["test-sink"],
    leaseExpiresAt: lease1,
    messageId,
    now: t0,
    workerId: "worker-a",
  });
  assert.equal(first?.attemptCount, 1);

  const t1 = new Date(lease1.getTime() + 1_000);
  const second = await postgresWorkerStore.claim({
    deliveryModes: ["test-sink"],
    leaseExpiresAt: new Date(t1.getTime() + worker.DELIVERY_LEASE_MS),
    messageId,
    now: t1,
    workerId: "worker-b",
  });
  assert.equal(second?.attemptCount, 2);

  const sameMs = new Date(t1.getTime() + 50);
  assert.equal(
    await postgresWorkerStore.markSent({
      attemptCount: 2,
      messageId,
      now: sameMs,
      providerMessageId: "provider-b",
      workerId: "worker-b",
    }),
    true,
  );
  // Stale worker-a collides on the exact same millisecond after worker-b won.
  assert.equal(
    await postgresWorkerStore.markSent({
      attemptCount: 1,
      messageId,
      now: sameMs,
      providerMessageId: "provider-a",
      workerId: "worker-a",
    }),
    false,
  );

  const deliveredEvents = await db
    .select({ id: events.id, type: events.type })
    .from(events)
    .where(eq(events.messageId, messageId));
  assert.equal(deliveredEvents.length, 1);
  assert.equal(deliveredEvents[0]?.type, "delivered");
});
