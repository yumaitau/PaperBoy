import { afterEach, beforeEach, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { and, asc, count, eq } from "drizzle-orm";
import { installTestDatabase, type LocalDatabase } from "../src/db/local";
import {
  emailSuppressions,
  events,
  messages,
  orgMembers,
  providerEventIngestions,
  webhookDeliveries,
  webhookEndpoints,
} from "../src/db/schema";
import { AuthorizationError } from "../src/lib/authorization";
import {
  ingestOutboundProviderEvent,
  OutboundProviderEventError,
} from "../src/lib/outbound-provider-events";
import { interleaveBeforeNextBatch } from "./d1-test-helpers";
import { seedMember, seedOrg } from "./helpers/d1-seed";

let local: LocalDatabase;
beforeEach(() => {
  local = installTestDatabase();
});
afterEach(() => local.close());

async function fixture(name: string, messageId: string) {
  const payload = JSON.parse(
    await readFile(
      new URL(`fixtures/providers/${name}.json`, import.meta.url),
      "utf8",
    ),
  );
  if (typeof payload.Message === "string") {
    const message = JSON.parse(payload.Message);
    message.mail.tags.paperboy_message_id = [messageId];
    payload.Message = JSON.stringify(message);
  } else {
    payload.detail.mail.tags.paperboy_message_id = [messageId];
  }
  return payload;
}

test("SES provider events correlate, replay idempotently, and update tenant suppressions", async () => {
  const { db } = local;
  const orgId = await seedOrg(db, "SES events");
  const otherOrgId = await seedOrg(db, "Other SES events");
  const userId = await seedMember(db, [orgId]);
  const otherUserId = await seedMember(db, [otherOrgId]);
  const messageId = crypto.randomUUID();
  const providerMessageId = "010001-ses-message-fixture";
  const receivedAt = new Date("2026-08-24T01:06:00.000Z");
  await db.insert(messages).values({
    deliveryMode: "live",
    environment: "live",
    from: "news@example.com",
    id: messageId,
    orgId,
    outboundProvider: "aws-ses",
    providerMessageId,
    sentAt: receivedAt,
    status: "sent",
    subject: "SES event fixture",
    textBody: "SES event fixture",
    to: ["reader@example.net"],
  });

  const bouncePayload = await fixture("aws-ses-sns-bounce", messageId);
  const first = await ingestOutboundProviderEvent({
    actorUserId: userId,
    now: receivedAt,
    orgId,
    payload: bouncePayload,
    provider: "aws-ses",
  });
  const replay = await ingestOutboundProviderEvent({
    actorUserId: userId,
    now: new Date("2026-08-24T01:07:00.000Z"),
    orgId,
    payload: bouncePayload,
    provider: "aws-ses",
  });
  expect(first[0].messageId).toBe(messageId);
  expect(first[0].type).toBe("bounced");
  expect(first[0].suppressionCount).toBe(1);
  expect(first[0].replayed).toBe(false);
  expect(replay[0].eventId).toBe(first[0].eventId);
  expect(replay[0].replayed).toBe(true);
  expect(replay[0].createdAt).toEqual(receivedAt);

  const complaint = await ingestOutboundProviderEvent({
    actorUserId: userId,
    now: receivedAt,
    orgId,
    payload: await fixture("aws-ses-sns-complaint", messageId),
    provider: "aws-ses",
  });
  const delivery = await ingestOutboundProviderEvent({
    actorUserId: userId,
    now: receivedAt,
    orgId,
    payload: await fixture("aws-ses-sns-delivery", messageId),
    provider: "aws-ses",
  });
  const delay = await ingestOutboundProviderEvent({
    actorUserId: userId,
    now: receivedAt,
    orgId,
    payload: await fixture("aws-ses-eventbridge-delay", messageId),
    provider: "aws-ses",
  });
  expect(complaint[0].type).toBe("complained");
  expect(delivery[0].type).toBe("delivered");
  expect(delay[0].type).toBe("deferred");

  const [suppression] = await db
    .select({
      email: emailSuppressions.email,
      reason: emailSuppressions.reason,
    })
    .from(emailSuppressions)
    .where(eq(emailSuppressions.orgId, orgId));
  expect(suppression).toEqual({
    email: "reader@example.net",
    reason: "complained",
  });
  const timeline = await db
    .select({ data: events.data, type: events.type })
    .from(events)
    .where(eq(events.messageId, messageId))
    .orderBy(asc(events.createdAt));
  expect(timeline.map((event) => event.type)).toEqual([
    "bounced",
    "complained",
    "delivered",
    "deferred",
  ]);
  expect(JSON.stringify(timeline).includes("reader@example.net")).toBe(false);
  expect(JSON.stringify(timeline).includes("diagnosticCode")).toBe(false);
  const [{ ingestionCount }] = await db
    .select({ ingestionCount: count() })
    .from(providerEventIngestions)
    .where(eq(providerEventIngestions.orgId, orgId));
  expect(Number(ingestionCount)).toBe(4);

  const rejectedNoMatchingMessage = await ingestOutboundProviderEvent({
    actorUserId: otherUserId,
    now: receivedAt,
    orgId: otherOrgId,
    payload: bouncePayload,
    provider: "aws-ses",
  }).catch((error: unknown) => error);
  expect(rejectedNoMatchingMessage).toBeInstanceOf(OutboundProviderEventError);
  expect(rejectedNoMatchingMessage).toMatchObject({
    code: "NO_MATCHING_MESSAGE",
  });

  const pendingMessageId = crypto.randomUUID();
  await db.insert(messages).values({
    attemptCount: 1,
    deliveryMode: "live",
    environment: "live",
    from: "news@example.com",
    id: pendingMessageId,
    lastAttemptAt: receivedAt,
    leaseExpiresAt: new Date(receivedAt.getTime() + 60_000),
    orgId,
    outboundProvider: "aws-ses",
    providerMessageId: null,
    status: "sending",
    subject: "SES pending delivery fixture",
    textBody: "SES pending delivery fixture",
    to: ["reader@example.net"],
    workerId: "ses-pending-test-worker",
  });
  const pendingPayload = await fixture(
    "aws-ses-sns-delivery",
    pendingMessageId,
  );
  pendingPayload.MessageId = `pending-${crypto.randomUUID()}`;
  const rejectedMessageDeliveryPending = await ingestOutboundProviderEvent({
    actorUserId: userId,
    now: receivedAt,
    orgId,
    payload: pendingPayload,
    provider: "aws-ses",
  }).catch((error: unknown) => error);
  expect(rejectedMessageDeliveryPending).toBeInstanceOf(
    OutboundProviderEventError,
  );
  expect(rejectedMessageDeliveryPending).toMatchObject({
    code: "MESSAGE_DELIVERY_PENDING",
  });
});

test("concurrent duplicate provider events are ingested once", async () => {
  const { db } = local;
  const orgId = await seedOrg(db, "SES concurrency");
  const userId = await seedMember(db, [orgId]);
  const messageId = crypto.randomUUID();
  await db.insert(messages).values({
    deliveryMode: "live",
    environment: "live",
    from: "news@example.com",
    id: messageId,
    orgId,
    outboundProvider: "aws-ses",
    providerMessageId: "010001-ses-message-fixture",
    sentAt: new Date(),
    status: "sent",
    subject: "s",
    textBody: "t",
    to: ["reader@example.net"],
  });
  const payload = await fixture("aws-ses-sns-bounce", messageId);
  const results = await Promise.all(
    [0, 1, 2].map(() =>
      ingestOutboundProviderEvent({
        actorUserId: userId,
        orgId,
        payload,
        provider: "aws-ses",
      }),
    ),
  );
  expect(new Set(results.map((result) => result[0].eventId)).size).toBe(1);
  expect(results.filter((result) => !result[0].replayed)).toHaveLength(1);
  expect(await db.select().from(providerEventIngestions)).toHaveLength(1);
  expect(await db.select().from(events)).toHaveLength(1);
});

test("SES event ingestion batches lookups and correlates by providerMessageId alone", async () => {
  const { db } = local;
  const orgId = await seedOrg(db, "SES provider-id correlation");
  const userId = await seedMember(db, [orgId]);
  const messageId = crypto.randomUUID();
  const providerMessageId = `ses-provider-only-${crypto.randomUUID()}`;
  const receivedAt = new Date("2026-08-24T01:06:00.000Z");
  await db.insert(messages).values({
    deliveryMode: "live",
    environment: "live",
    from: "news@example.com",
    id: messageId,
    orgId,
    outboundProvider: "aws-ses",
    providerMessageId,
    sentAt: receivedAt,
    status: "sent",
    subject: "Provider-ID only",
    textBody: "Body",
    to: ["reader@example.net"],
  });

  const payload = await fixture("aws-ses-sns-delivery", messageId);
  const inner = JSON.parse(payload.Message);
  delete inner.mail.tags.paperboy_message_id;
  inner.mail.messageId = providerMessageId;
  payload.Message = JSON.stringify(inner);
  payload.MessageId = `provider-only-${crypto.randomUUID()}`;

  let batchCalls = 0;
  const originalBatch = db.batch;
  (db as { batch: unknown }).batch = function (...args: unknown[]) {
    batchCalls += 1;
    return (originalBatch as (...a: unknown[]) => unknown).apply(this, args);
  };
  try {
    const result = await ingestOutboundProviderEvent({
      actorUserId: userId,
      now: receivedAt,
      orgId,
      payload,
      provider: "aws-ses",
    });
    expect(result).toHaveLength(1);
    expect(result[0].messageId).toBe(messageId);
    expect(result[0].type).toBe("delivered");
    // One batched read + one batched write.
    expect(batchCalls).toBe(2);
  } finally {
    (db as { batch: unknown }).batch = originalBatch;
  }
});

test("ingestOutboundProviderEvent fails closed on concurrent actor demotion before write batch", async () => {
  const { db } = local;
  const orgId = await seedOrg(db, "SES demotion race");
  const userId = await seedMember(db, [orgId]);
  const messageId = crypto.randomUUID();
  const receivedAt = new Date("2026-08-24T01:06:00.000Z");
  await db.insert(webhookEndpoints).values({
    encryptedSecret: "integration-only-secret-placeholder-32",
    orgId,
    url: "https://hooks.example.com/ses",
  });
  await db.insert(messages).values({
    deliveryMode: "live",
    environment: "live",
    from: "news@example.com",
    id: messageId,
    orgId,
    outboundProvider: "aws-ses",
    providerMessageId: "010001-ses-message-fixture",
    sentAt: receivedAt,
    status: "sent",
    subject: "Demotion race",
    textBody: "Body",
    to: ["reader@example.net"],
  });

  const payload = await fixture("aws-ses-sns-bounce", messageId);
  const race = interleaveBeforeNextBatch(local, async () => {
    await db
      .update(orgMembers)
      .set({ role: "member" })
      .where(and(eq(orgMembers.orgId, orgId), eq(orgMembers.userId, userId)));
  });
  try {
    await expect(
      ingestOutboundProviderEvent({
        actorUserId: userId,
        now: receivedAt,
        orgId,
        payload,
        provider: "aws-ses",
      }),
    ).rejects.toBeInstanceOf(AuthorizationError);
  } finally {
    race.restore();
  }
  expect(race.fired()).toBe(true);
  expect(await db.select().from(events)).toHaveLength(0);
  expect(await db.select().from(emailSuppressions)).toHaveLength(0);
  expect(await db.select().from(providerEventIngestions)).toHaveLength(0);
  expect(await db.select().from(webhookDeliveries)).toHaveLength(0);
});

test("ingestOutboundProviderEvent rejects oversized or deeply nested payloads before serialization", async () => {
  const { db } = local;
  const orgId = await seedOrg(db, "SES payload bounds");
  const userId = await seedMember(db, [orgId]);

  let nested: Record<string, unknown> = { leaf: "x" };
  for (let i = 0; i < 80; i += 1) {
    nested = { child: nested };
  }

  for (const payload of [nested, { blob: "x".repeat(600_000) }]) {
    const error = await ingestOutboundProviderEvent({
      actorUserId: userId,
      orgId,
      payload,
      provider: "aws-ses",
    }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(OutboundProviderEventError);
    expect(error).toMatchObject({ code: "INVALID_EVENT" });
  }
});

test("ingestOutboundProviderEvent falls back to current time when now is an invalid Date", async () => {
  const { db } = local;
  const orgId = await seedOrg(db, "SES invalid now");
  const userId = await seedMember(db, [orgId]);
  const messageId = crypto.randomUUID();
  const sentAt = new Date("2026-08-24T01:00:00.000Z");
  await db.insert(messages).values({
    deliveryMode: "live",
    environment: "live",
    from: "news@example.com",
    id: messageId,
    orgId,
    outboundProvider: "aws-ses",
    providerMessageId: "010001-ses-invalid-now",
    sentAt,
    status: "sent",
    subject: "Invalid now",
    textBody: "Body",
    to: ["reader@example.net"],
  });

  const payload = await fixture("aws-ses-sns-delivery", messageId);
  const inner = JSON.parse(payload.Message);
  inner.mail.messageId = "010001-ses-invalid-now";
  payload.Message = JSON.stringify(inner);
  payload.MessageId = `invalid-now-${crypto.randomUUID()}`;

  const result = await ingestOutboundProviderEvent({
    actorUserId: userId,
    now: new Date("not-a-date"),
    orgId,
    payload,
    provider: "aws-ses",
  });
  expect(result).toHaveLength(1);
  expect(Number.isFinite(result[0].createdAt.getTime())).toBe(true);
});
