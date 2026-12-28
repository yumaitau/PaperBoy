import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { installTestDatabase, type LocalDatabase } from "../src/db/local";
import {
  apiKeys,
  awsSesSendReservations,
  broadcastRecipients,
  broadcasts,
  contacts,
  emailSuppressions,
  events,
  messageAttachments,
  messages,
  orgMembers,
  orgs,
  sendRateLimitWindows,
  users,
} from "../src/db/schema";
import { cancelEmail, rescheduleEmail } from "../src/lib/message-lifecycle";
import { queueEmail } from "../src/lib/messages";
import { postgresAwsSesQuotaGuard } from "../src/lib/postgres-aws-ses-quota-guard";
import { postgresWorkerStore } from "../src/lib/postgres-worker-store";
import { unsubscribe } from "../src/lib/unsubscribe";
import { createUnsubscribeToken } from "../src/lib/unsubscribe-core";
import { interleaveBeforeNextBatch } from "./d1-test-helpers";

let local: LocalDatabase;
beforeEach(() => {
  local = installTestDatabase();
});
afterEach(() => local.close());

const payload = {
  from: "news@example.com",
  subject: "Guard proof",
  text: "Body",
  to: "reader@example.net",
};

async function tenant(role = "admin") {
  const { db } = local;
  const orgId = randomUUID();
  const userId = `guard-${randomUUID()}`;
  const apiKeyId = randomUUID();
  await db.insert(orgs).values({ id: orgId, name: "Guards" });
  await db.insert(users).values({ id: userId, email: `${userId}@example.com`, name: "Guard operator" });
  await db.insert(orgMembers).values({ orgId, role, userId });
  await db.insert(apiKeys).values({
    createdByUserId: userId,
    environment: "test",
    id: apiKeyId,
    keyHash: `hash-${randomUUID()}`,
    keyId: `key-${randomUUID()}`,
    name: "Guard key",
    orgId,
  });
  const principal = { actorUserId: userId, apiKeyId, environment: "test" as const, orgId, scopes: null };
  return { orgId, principal, userId };
}

const eventTypes = async (messageId: string) =>
  (
    await local.db
      .select({ type: events.type })
      .from(events)
      .where(eq(events.messageId, messageId))
      .orderBy(events.createdAt, events.sequence)
  ).map((event) => event.type);

describe("queueEmail", () => {
  test("a scheduled send writes queued then scheduled events and stores attachments", async () => {
    const { principal } = await tenant();
    const stored: string[] = [];
    const scheduledAt = new Date(Date.now() + 3_600_000);
    const queued = await queueEmail({
      allowAttachments: true,
      attachmentStore: {
        async delete() {},
        async put({ storageKey }: { storageKey: string }) {
          stored.push(storageKey);
        },
        async read() {
          throw new Error("unused");
        },
      } as never,
      payload: {
        ...payload,
        attachments: [{ content: Buffer.from("hello").toString("base64"), content_type: "text/plain", filename: "a.txt" }],
        scheduled_at: scheduledAt.toISOString(),
      },
      principal,
    });
    expect(queued.status).toBe("queued");
    expect(await eventTypes(queued.id)).toEqual(["queued", "scheduled"]);
    const [row] = await local.db.select().from(messages).where(eq(messages.id, queued.id));
    expect(row.scheduledAt?.toISOString()).toBe(scheduledAt.toISOString());
    expect(row.nextAttemptAt.toISOString()).toBe(scheduledAt.toISOString());
    expect(row.createdAt.getTime()).toBe(queued.createdAt.getTime());
    const attachments = await local.db
      .select()
      .from(messageAttachments)
      .where(eq(messageAttachments.messageId, queued.id));
    expect(attachments.map((attachment) => [attachment.filename, attachment.byteSize, attachment.storageKey])).toEqual([
      ["a.txt", 5, stored[0]],
    ]);
  });

  test("a failed batch deletes stored attachment bytes and leaves no rows", async () => {
    const { orgId, principal } = await tenant();
    const deleted: string[] = [];
    const race = interleaveBeforeNextBatch(local, async () => {
      await local.db.insert(emailSuppressions).values({ email: "reader@example.net", orgId, reason: "bounced" });
    });
    try {
      await expect(
        queueEmail({
          allowAttachments: true,
          attachmentStore: {
            async delete(key: string) {
              deleted.push(key);
            },
            async put() {},
            async read() {
              throw new Error("unused");
            },
          } as never,
          payload: {
            ...payload,
            attachments: [{ content: Buffer.from("x").toString("base64"), content_type: "text/plain", filename: "x.txt" }],
          },
          principal,
        }),
      ).rejects.toMatchObject({ code: "RECIPIENT_SUPPRESSED" });
    } finally {
      race.restore();
    }
    expect(deleted).toHaveLength(1);
    expect(await local.db.select().from(messages)).toHaveLength(0);
    expect(await local.db.select().from(events)).toHaveLength(0);
    expect(await local.db.select().from(messageAttachments)).toHaveLength(0);
    expect(await local.db.select().from(sendRateLimitWindows)).toHaveLength(0);
  });

  test("a broadcast recipient lease links one message and replays it on reclaim", async () => {
    const { db } = local;
    const { orgId, principal } = await tenant();
    const broadcastId = randomUUID();
    const recipientId = randomUUID();
    const claimedAt = new Date("2026-08-24T00:00:00.000Z");
    await db.insert(broadcasts).values({
      environment: "test",
      from: "news@example.com",
      id: broadcastId,
      name: "Lease",
      orgId,
      templateName: "T",
      templateSubject: "S",
      templateText: "Body",
    } as never);
    await db.insert(broadcastRecipients).values({
      broadcastId,
      email: "reader@example.net",
      id: recipientId,
      position: 0,
      status: "processing",
      updatedAt: claimedAt,
    });
    const lease = { broadcastId, claimedAt, recipientId };
    const first = await queueEmail({ broadcastRecipient: lease, payload, principal });
    expect(first.replayed).toBe(false);
    const [recipient] = await db.select().from(broadcastRecipients).where(eq(broadcastRecipients.id, recipientId));
    expect(recipient.messageId).toBe(first.id);
    expect(recipient.status).toBe("queued");
    expect(recipient.processedAt?.getTime()).toBe(first.createdAt.getTime());

    const again = await queueEmail({ broadcastRecipient: lease, payload, principal });
    expect(again).toMatchObject({ id: first.id, replayed: true });
    expect(await db.select().from(messages)).toHaveLength(1);
  });

  test("a broadcast lease taken over between pre-check and batch inserts nothing", async () => {
    const { db } = local;
    const { orgId, principal } = await tenant();
    const broadcastId = randomUUID();
    const recipientId = randomUUID();
    const claimedAt = new Date("2026-08-24T00:00:00.000Z");
    await db.insert(broadcasts).values({
      environment: "test",
      from: "news@example.com",
      id: broadcastId,
      name: "Lease",
      orgId,
      templateName: "T",
      templateSubject: "S",
      templateText: "Body",
    } as never);
    await db.insert(broadcastRecipients).values({
      broadcastId,
      email: "reader@example.net",
      id: recipientId,
      position: 0,
      status: "processing",
      updatedAt: claimedAt,
    });
    const race = interleaveBeforeNextBatch(local, async () => {
      await db
        .update(broadcastRecipients)
        .set({ updatedAt: new Date(claimedAt.getTime() + 1) })
        .where(eq(broadcastRecipients.id, recipientId));
    });
    try {
      await expect(
        queueEmail({ broadcastRecipient: { broadcastId, claimedAt, recipientId }, payload, principal }),
      ).rejects.toThrow("Broadcast recipient lease is no longer current.");
    } finally {
      race.restore();
    }
    expect(await db.select().from(messages)).toHaveLength(0);
    expect(await db.select().from(sendRateLimitWindows)).toHaveLength(0);
  });
});

describe("cancel and reschedule", () => {
  test("cancel records one event; a second cancel and reschedule are rejected", async () => {
    const { principal } = await tenant();
    const queued = await queueEmail({ payload, principal });
    // Event sequence is ms-based with a random suffix (message-events.ts).
    await Bun.sleep(2);
    const now = new Date();
    const detail = await cancelEmail({ messageId: queued.id, now, principal });
    expect(detail.status).toBe("cancelled");
    expect(await eventTypes(queued.id)).toEqual(["queued", "cancelled"]);
    await expect(cancelEmail({ messageId: queued.id, principal })).rejects.toMatchObject({ code: "NOT_CANCELLABLE" });
    await expect(
      rescheduleEmail({ messageId: queued.id, payload: { scheduled_at: null }, principal }),
    ).rejects.toMatchObject({ code: "NOT_RESCHEDULABLE" });
    expect(await eventTypes(queued.id)).toEqual(["queued", "cancelled"]);
  });

  test("a worker claim between read and write makes cancel fail without an event", async () => {
    const { principal } = await tenant();
    const queued = await queueEmail({ payload, principal });
    const race = interleaveBeforeNextBatch(local, async () => {
      const now = new Date(Date.now() + 1_000);
      const claimed = await postgresWorkerStore.claim({
        deliveryModes: ["test-sink"],
        leaseExpiresAt: new Date(now.getTime() + 60_000),
        messageId: queued.id,
        now,
        workerId: "racing-worker",
      });
      expect(claimed?.id).toBe(queued.id);
    });
    try {
      await expect(cancelEmail({ messageId: queued.id, principal })).rejects.toMatchObject({ code: "NOT_CANCELLABLE" });
    } finally {
      race.restore();
    }
    const [row] = await local.db.select().from(messages).where(eq(messages.id, queued.id));
    expect(row.status).toBe("sending");
    expect(row.cancelledAt).toBeNull();
    expect(await eventTypes(queued.id)).toEqual(["queued"]);
  });

  test("reschedule moves a queued message and is guarded on status", async () => {
    const { principal } = await tenant();
    const queued = await queueEmail({ payload, principal });
    const now = new Date();
    const later = new Date(now.getTime() + 3_600_000);
    const detail = await rescheduleEmail({
      messageId: queued.id,
      now,
      payload: { scheduled_at: later.toISOString() },
      principal,
    });
    expect(detail.scheduledAt?.toISOString()).toBe(later.toISOString());
    const [row] = await local.db.select().from(messages).where(eq(messages.id, queued.id));
    expect(row.nextAttemptAt.toISOString()).toBe(later.toISOString());
    await local.db.update(messages).set({ status: "cancelled", cancelledAt: now }).where(eq(messages.id, queued.id));
    await expect(
      rescheduleEmail({ messageId: queued.id, payload: { scheduled_at: later.toISOString() }, principal }),
    ).rejects.toMatchObject({ code: "NOT_RESCHEDULABLE" });
  });

  test("lifecycle calls enforce permission and tenant scope", async () => {
    const { principal } = await tenant();
    const queued = await queueEmail({ payload, principal });
    const { principal: other } = await tenant();
    await expect(cancelEmail({ messageId: queued.id, principal: other })).rejects.toMatchObject({ code: "MESSAGE_NOT_FOUND" });
    await expect(
      cancelEmail({ messageId: queued.id, principal: { ...principal, actorUserId: "nobody" } }),
    ).rejects.toMatchObject({ code: "MEMBERSHIP_REQUIRED" });
    await expect(
      cancelEmail({ messageId: queued.id, principal: { ...principal, environment: "live" } }),
    ).rejects.toMatchObject({ code: "MESSAGE_NOT_FOUND" });
  });
});

describe("unsubscribe", () => {
  test("marks every same-address contact once and never downgrades a stronger suppression", async () => {
    const { db } = local;
    const { orgId } = await tenant();
    const key = Buffer.alloc(32, 3);
    const contactId = randomUUID();
    const twinId = randomUUID();
    const { audiences } = await import("../src/db/schema");
    const [audienceA] = await db.insert(audiences).values({ name: "A", orgId }).returning();
    const [audienceB] = await db.insert(audiences).values({ name: "B", orgId }).returning();
    await db.insert(contacts).values([
      { audienceId: audienceA.id, email: "reader@example.net", id: contactId, orgId },
      { audienceId: audienceB.id, email: "reader@example.net", id: twinId, orgId },
    ] as never);
    const token = createUnsubscribeToken({ contactId, email: "reader@example.net", key, orgId });
    const first = await unsubscribe({ key, now: new Date("2026-01-01T00:00:00Z"), token });
    expect(first).toEqual({ replayed: false, unsubscribedAt: new Date("2026-01-01T00:00:00Z") });
    const second = await unsubscribe({ key, now: new Date("2026-02-01T00:00:00Z"), token });
    expect(second).toEqual({ replayed: true, unsubscribedAt: new Date("2026-01-01T00:00:00Z") });
    const rows = await db.select({ at: contacts.unsubscribedAt }).from(contacts).where(eq(contacts.orgId, orgId));
    expect(rows.map((row) => row.at?.toISOString())).toEqual([
      "2026-01-01T00:00:00.000Z",
      "2026-01-01T00:00:00.000Z",
    ]);
    await db
      .update(emailSuppressions)
      .set({ reason: "complained" })
      .where(and(eq(emailSuppressions.orgId, orgId), eq(emailSuppressions.email, "reader@example.net")));
    await unsubscribe({ key, token });
    const [suppression] = await db.select().from(emailSuppressions).where(eq(emailSuppressions.orgId, orgId));
    expect(suppression.reason).toBe("complained");
    await expect(unsubscribe({ key, token: "nope" })).rejects.toMatchObject({ code: "INVALID_TOKEN" });
    await expect(
      unsubscribe({ key, now: new Date("not-a-date"), token }),
    ).rejects.toBeInstanceOf(RangeError);
  });
});

describe("Amazon SES quota guard", () => {
  const scopeHash = "a".repeat(64);
  const keyOf = (label: string) => new Bun.CryptoHasher("sha256").update(label).digest("hex");
  const snapshot = (overrides: Partial<{ max24HourSend: number; sentLast24Hours: number }> = {}) => ({
    max24HourSend: 1_000,
    maxSendRate: 10,
    observedAt: new Date(Date.now() - 1_000),
    sentLast24Hours: 0,
    ...overrides,
  });

  test("parallel reservations get distinct, spaced slots and replay by key", async () => {
    const now = new Date();
    const results = await Promise.all(
      Array.from({ length: 5 }, (_, index) =>
        postgresAwsSesQuotaGuard.reserve({
          now,
          recipientCount: 8,
          reservationKey: keyOf(`key-${index}`),
          scopeHash,
          snapshot: snapshot(),
        }),
      ),
    );
    const slots = results.map((result) => {
      expect("scheduledAt" in result).toBe(true);
      return (result as { scheduledAt: Date }).scheduledAt.getTime();
    });
    const sorted = [...slots].sort((a, b) => a - b);
    // 8 recipients at 8/s (80% of 10/s) is one second per reservation.
    for (let index = 1; index < sorted.length; index += 1) {
      expect(sorted[index] - sorted[index - 1]).toBe(1_000);
    }
    const replay = await postgresAwsSesQuotaGuard.reserve({
      now,
      recipientCount: 8,
      reservationKey: keyOf("key-2"),
      scopeHash,
      snapshot: snapshot(),
    });
    expect((replay as { scheduledAt: Date }).scheduledAt.getTime()).toBe(slots[2]);
    expect(await local.db.select().from(awsSesSendReservations)).toHaveLength(5);
  });

  test("the daily quota and the inline delay cap return retryAt", async () => {
    const now = new Date();
    const full = await postgresAwsSesQuotaGuard.reserve({
      now,
      recipientCount: 1,
      reservationKey: keyOf("daily"),
      scopeHash,
      snapshot: snapshot({ sentLast24Hours: 900 }),
    });
    expect("retryAt" in full).toBe(true);
    expect((full as { reason?: string }).reason).toBe("daily");
    const capped = await Promise.all(
      Array.from({ length: 8 }, (_, index) =>
        postgresAwsSesQuotaGuard.reserve({
          now,
          recipientCount: 8,
          reservationKey: keyOf(`burst-${index}`),
          scopeHash,
          snapshot: snapshot(),
        }),
      ),
    );
    const rateDeferred = capped.filter((result) => "retryAt" in result);
    expect(rateDeferred.length).toBeGreaterThan(0);
    expect(
      rateDeferred.every((result) => (result as { reason?: string }).reason === "rate"),
    ).toBe(true);
    expect(capped.filter((result) => "scheduledAt" in result).length).toBeGreaterThan(0);
  });

  test("reservations anchor slot timing to caller-supplied now", async () => {
    const fixedNow = new Date("2026-09-15T12:00:00.000Z");
    const fixedScope = "b".repeat(64);
    const result = await postgresAwsSesQuotaGuard.reserve({
      now: fixedNow,
      recipientCount: 8,
      reservationKey: keyOf("anchored-clock"),
      scopeHash: fixedScope,
      snapshot: {
        max24HourSend: 1_000,
        maxSendRate: 10,
        observedAt: new Date(fixedNow.getTime() - 1_000),
        sentLast24Hours: 0,
      },
    });
    expect("scheduledAt" in result).toBe(true);
    const scheduled = (result as { scheduledAt: Date }).scheduledAt.getTime();
    expect(Math.abs(scheduled - fixedNow.getTime())).toBeLessThan(5_000);

    // Invalid dates and corrupted quota snapshots fail closed before touching D1.
    await expect(
      postgresAwsSesQuotaGuard.reserve({
        now: new Date("invalid"),
        recipientCount: 1,
        reservationKey: keyOf("invalid-now"),
        scopeHash: fixedScope,
        snapshot: {
          max24HourSend: 1_000,
          maxSendRate: 10,
          observedAt: fixedNow,
          sentLast24Hours: 0,
        },
      }),
    ).rejects.toBeInstanceOf(RangeError);

    await expect(
      postgresAwsSesQuotaGuard.reserve({
        now: fixedNow,
        recipientCount: 1,
        reservationKey: keyOf("nan-sent"),
        scopeHash: fixedScope,
        snapshot: {
          max24HourSend: 1_000,
          maxSendRate: 10,
          observedAt: fixedNow,
          sentLast24Hours: Number.NaN,
        },
      }),
    ).rejects.toBeInstanceOf(RangeError);

    // Uncontended reserve runs in 2 D1 batches (init+read batch, commit batch).
    let batches = 0;
    const originalBatch = local.db.batch.bind(local.db);
    (local.db as unknown as { batch: typeof local.db.batch }).batch = (async (
      statements: Parameters<typeof local.db.batch>[0],
    ) => {
      batches += 1;
      return originalBatch(statements);
    }) as unknown as typeof local.db.batch;
    try {
      const reserved = await postgresAwsSesQuotaGuard.reserve({
        now: new Date(fixedNow.getTime() + 10_000),
        recipientCount: 1,
        reservationKey: keyOf("two-batches"),
        scopeHash: "c".repeat(64),
        snapshot: {
          max24HourSend: 1_000,
          maxSendRate: 10,
          observedAt: fixedNow,
          sentLast24Hours: 0,
        },
      });
      expect("scheduledAt" in reserved).toBe(true);
      expect(batches).toBe(2);
    } finally {
      (local.db as unknown as { batch: typeof local.db.batch }).batch = originalBatch;
    }

    // Overflowing the next_available_at Date fails closed before mutating D1 state.
    await expect(
      postgresAwsSesQuotaGuard.reserve({
        now: fixedNow,
        recipientCount: Number.MAX_SAFE_INTEGER,
        reservationKey: keyOf("date-overflow"),
        scopeHash: "d".repeat(64),
        snapshot: {
          max24HourSend: -1,
          maxSendRate: 1e-6,
          observedAt: fixedNow,
          sentLast24Hours: 0,
        },
      }),
    ).rejects.toBeInstanceOf(RangeError);
    const overflowReservations = await local.db
      .select()
      .from(awsSesSendReservations)
      .where(eq(awsSesSendReservations.scopeHash, "d".repeat(64)));
    expect(overflowReservations).toHaveLength(0);
  });
});
