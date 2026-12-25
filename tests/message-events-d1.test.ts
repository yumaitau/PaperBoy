import { afterEach, beforeEach, test } from "bun:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { installTestDatabase, type LocalDatabase } from "../src/db/local";
import { apiKeys, messages, orgMembers, orgs, users } from "../src/db/schema";
import { handleGetMessageRequest, handleListMessageEventsRequest } from "../src/lib/message-http";
import { messageApiServices } from "../src/lib/message-api-services";
import { listMessageEvents, recordMessageEvent } from "../src/lib/message-events";
import { queueEmail } from "../src/lib/messages";
import { postgresWorkerStore } from "../src/lib/postgres-worker-store";
import { seedMember, seedOrg } from "./helpers/d1-seed";

let local: LocalDatabase;
beforeEach(() => {
  local = installTestDatabase();
});
afterEach(() => local.close());

/**
 * Event `sequence` is Date.now()*1000 plus a random 0-999 suffix
 * (message-events.ts), so writes in the same millisecond have no defined
 * order. Real requests are milliseconds apart; wait so same-`createdAt` events
 * keep their write order, as the PostgreSQL bigserial guaranteed.
 */
const settle = () => Bun.sleep(2);

test('stores an ordered tenant-safe message timeline with open opt-in', async () => {
  const { db } = local;
  const orgId = randomUUID();
  const otherOrgId = randomUUID();
  const apiKeyId = randomUUID();
  const userId = `event-user-${randomUUID()}`;
  const principal = {
  actorUserId: userId,
  apiKeyId,
  environment: "test" as const,
  orgId,
  scopes: null,
  };
  const payload = {
  from: "news@example.com",
  subject: "Timeline proof",
  text: "Private body",
  to: "reader@example.net",
  };

  await db.insert(orgs).values([
    { id: orgId, name: "Message event integration" },
    { id: otherOrgId, name: "Other organization" },
  ]);
  await db.insert(users).values({
    email: `${randomUUID()}@example.com`,
    id: userId,
    name: "Message event operator",
    timezone: "Australia/Sydney",
  });
  await db.insert(orgMembers).values([
    { orgId, role: "admin", userId },
    { orgId: otherOrgId, role: "member", userId },
  ]);
  await db.insert(apiKeys).values({
    createdByUserId: userId,
    environment: "test",
    id: apiKeyId,
    keyHash: `hash-${randomUUID()}`,
    keyId: `key-${randomUUID()}`,
    name: "Message event test key",
    orgId,
  });

  const queued = await queueEmail({
    idempotencyKey: "message-event-proof",
    payload,
    principal,
  });
  const replayed = await queueEmail({
    idempotencyKey: "message-event-proof",
    payload,
    principal,
  });
  assert.equal(replayed.id, queued.id);
  assert.equal(replayed.replayed, true);

  let timeline = await listMessageEvents({
    actorUserId: userId,
    environment: "test",
    messageId: queued.id,
    orgId,
  });
  assert.deepEqual(timeline.map((event) => event.type), ["queued"]);
  assert.equal(timeline[0].createdAt.getTime(), queued.createdAt.getTime());

  const eventAt = queued.createdAt;
  const workerId = `event-worker-${randomUUID()}`;
  await db
    .update(messages)
    .set({
      attemptCount: 1,
      lastAttemptAt: eventAt,
      leaseExpiresAt: new Date(eventAt.getTime() + 300_000),
      status: "sending",
      updatedAt: eventAt,
      workerId,
    })
    .where(eq(messages.id, queued.id));

  assert.equal(
    await postgresWorkerStore.markSent({
      attemptCount: 2,
      messageId: queued.id,
      now: eventAt,
      providerMessageId: null,
      workerId,
    }),
    false,
  );
  await settle();
  assert.equal(
    await postgresWorkerStore.markSent({
      attemptCount: 1,
      messageId: queued.id,
      now: eventAt,
      providerMessageId: null,
      workerId,
    }),
    true,
  );

  await settle();
  await recordMessageEvent({
    createdAt: eventAt,
    data: { diagnostic: "safe" },
    messageId: queued.id,
    type: "bounced",
  });
  await settle();
  await recordMessageEvent({
    createdAt: eventAt,
    messageId: queued.id,
    type: "complained",
  });
  await assert.rejects(
    recordMessageEvent({
      createdAt: eventAt,
      messageId: queued.id,
      type: "opened",
    }),
    (error: any) => error?.code === "OPEN_TRACKING_DISABLED",
  );

  timeline = await listMessageEvents({
    actorUserId: userId,
    environment: "test",
    messageId: queued.id,
    orgId,
  });
  assert.deepEqual(timeline.map((event) => event.type), [
    "queued",
    "delivered",
    "bounced",
    "complained",
  ]);
  assert.equal(timeline.some((event) => event.type === "opened"), false);

  await db
    .update(messages)
    .set({ openTrackingEnabled: true })
    .where(eq(messages.id, queued.id));
  await settle();
  const firstOpen = await recordMessageEvent({
    createdAt: eventAt,
    messageId: queued.id,
    type: "opened",
  });
  const duplicateOpen = await recordMessageEvent({
    createdAt: new Date(eventAt.getTime() + 1_000),
    messageId: queued.id,
    type: "opened",
  });
  assert.equal(duplicateOpen.id, firstOpen.id);

  timeline = await listMessageEvents({
    actorUserId: userId,
    environment: "test",
    messageId: queued.id,
    orgId,
  });
  assert.deepEqual(timeline.map((event) => event.type), [
    "queued",
    "delivered",
    "bounced",
    "complained",
    "opened",
  ]);
  assert.equal(
    timeline.every(
      (event, index) => index === 0 || event.sequence > timeline[index - 1].sequence,
    ),
    true,
  );

  const dependencies: any = {
    authenticate: async () => principal,
    services: messageApiServices,
  };
  let selectCount = 0;
  const originalSelect = db.select.bind(db);
  db.select = ((...args: Parameters<typeof db.select>) => {
    selectCount += 1;
    return originalSelect(...args);
  }) as typeof db.select;
  let detailResponse: Response;
  try {
    detailResponse = await handleGetMessageRequest(
      new Request(`https://paperboy.test/api/v1/emails/${queued.id}`),
      queued.id,
      dependencies,
    );
  } finally {
    db.select = originalSelect;
  }
  // 1 auth membership check + 1 message read + 1 attachments read (no duplicate messages query).
  assert.equal(selectCount, 3);
  const eventsResponse = await handleListMessageEventsRequest(
    new Request(`https://paperboy.test/api/v1/emails/${queued.id}/events`),
    queued.id,
    dependencies,
  );
  const detail: any = await detailResponse.json();
  const eventBody: any = await eventsResponse.json();
  assert.equal(detailResponse.status, 200);
  assert.equal(detail.status, "sent");
  assert.equal(detail.open_tracking_enabled, true);
  assert.match(detail.created_at, /Z$/);
  assert.deepEqual(eventBody.data.map((event: any) => event.type), [
    "queued",
    "delivered",
    "bounced",
    "complained",
    "opened",
  ]);
  assert.equal(eventBody.data.every((event: any) => event.created_at.endsWith("Z")), true);

  for (const hiddenContext of [
    { environment: "live", orgId },
    { environment: "test", orgId: otherOrgId },
  ]) {
    await assert.rejects(
      listMessageEvents({
        actorUserId: userId,
        messageId: queued.id,
        ...(hiddenContext as { environment: "live" | "test"; orgId: string }),
      }),
      (error: any) => error?.code === "MESSAGE_NOT_FOUND",
    );
  }
});

test("batched message detail, events, and attachment reads run in one batch and enforce membership first", async () => {
  const {
    attachmentDownloadUrl,
    getMessageAttachment,
    listMessageAttachments,
  } = await import("../src/lib/message-sharing");
  const { getMessageDetail, getMessageDetailWithEvents } = await import(
    "../src/lib/message-events"
  );
  const { db } = local;
  const orgId = await seedOrg(db, "Batched message reads");
  const ownerId = await seedMember(db, [orgId], "owner");
  const outsiderId = crypto.randomUUID();

  const [msg] = await db
    .insert(messages)
    .values({
      environment: "test",
      from: "news@example.com",
      orgId,
      subject: "Batch check",
      textBody: "Body",
      to: ["reader@example.net"],
    })
    .returning();

  // Outsider gets MEMBERSHIP_REQUIRED before MESSAGE_NOT_FOUND even on non-UUID IDs.
  const isMembershipRequired = (error: unknown) =>
    Boolean(
      error &&
        typeof error === "object" &&
        "code" in error &&
        error.code === "MEMBERSHIP_REQUIRED",
    );
  for (const messageId of ["not-a-uuid", msg.id]) {
    await assert.rejects(
      getMessageDetail({ actorUserId: outsiderId, environment: "test", messageId, orgId }),
      isMembershipRequired,
    );
    await assert.rejects(
      getMessageDetailWithEvents({ actorUserId: outsiderId, messageId, orgId }),
      isMembershipRequired,
    );
    await assert.rejects(
      listMessageEvents({ actorUserId: outsiderId, environment: "test", messageId, orgId }),
      isMembershipRequired,
    );
    await assert.rejects(
      listMessageAttachments({ actorUserId: outsiderId, environment: "test", messageId, orgId }),
      isMembershipRequired,
    );
    await assert.rejects(
      getMessageAttachment({
        actorUserId: outsiderId,
        attachmentId: "not-a-uuid",
        environment: "test",
        messageId,
        orgId,
      }),
      isMembershipRequired,
    );
    await assert.rejects(
      attachmentDownloadUrl({
        actorUserId: outsiderId,
        attachmentId: "not-a-uuid",
        environment: "test",
        messageId,
        orgId,
      }),
      isMembershipRequired,
    );
  }

  // Authorized reads each complete in 1 db.batch call.
  let batchCalls = 0;
  const originalBatch = db.batch.bind(db);
  db.batch = ((...args: Parameters<typeof db.batch>) => {
    batchCalls += 1;
    return originalBatch(...args);
  }) as unknown as typeof db.batch;
  try {
    batchCalls = 0;
    const detail = await getMessageDetail({
      actorUserId: ownerId,
      environment: "test",
      messageId: msg.id,
      orgId,
    });
    assert.equal(detail.id, msg.id);
    assert.equal(batchCalls, 1);

    batchCalls = 0;
    const withEvents = await getMessageDetailWithEvents({
      actorUserId: ownerId,
      messageId: msg.id,
      orgId,
    });
    assert.equal(withEvents.message.id, msg.id);
    assert.equal(batchCalls, 1);

    batchCalls = 0;
    const eventsList = await listMessageEvents({
      actorUserId: ownerId,
      environment: "test",
      messageId: msg.id,
      orgId,
    });
    assert.deepEqual(eventsList, []);
    assert.equal(batchCalls, 1);

    batchCalls = 0;
    const attachmentsList = await listMessageAttachments({
      actorUserId: ownerId,
      environment: "test",
      messageId: msg.id,
      orgId,
    });
    assert.deepEqual(attachmentsList, []);
    assert.equal(batchCalls, 1);
  } finally {
    db.batch = originalBatch;
  }
});
