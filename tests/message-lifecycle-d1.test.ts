import { afterEach, beforeEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import type { LocalDatabase } from "../src/db/local";
import {
  audiences,
  contacts,
  emailSuppressions,
  events,
  messages,
  orgs,
  webhookDeliveries,
} from "../src/db/schema";
import type { ApiKeyPrincipal } from "../src/lib/api-key-auth";
import { AuthorizationError } from "../src/lib/authorization";
import {
  cancelEmail,
  MessageLifecycleError,
  rescheduleEmail,
} from "../src/lib/message-lifecycle";
import { listRequestLogs } from "../src/lib/request-logs";
import { unsubscribe } from "../src/lib/unsubscribe";
import { createUnsubscribeToken } from "../src/lib/unsubscribe-core";
import { createWebhook, listWebhookEvents } from "../src/lib/webhooks";
import {
  installD1TestDatabase,
  interleaveBeforeNextBatch,
  rejection,
  seedOrgUsers,
} from "./d1-test-helpers";

let local: LocalDatabase;

beforeEach(() => {
  local = installD1TestDatabase();
});

afterEach(() => {
  local.close();
});

test("rescheduleEmail and cancelEmail enforce permission ordering, UUID validation, state transitions, and webhook fan-out on D1", async () => {
  const orgId = crypto.randomUUID();
  const otherOrgId = crypto.randomUUID();
  const adminId = crypto.randomUUID();
  const memberId = crypto.randomUUID();
  const otherAdminId = crypto.randomUUID();
  await seedOrgUsers(local, {
    members: [
      { orgId, role: "admin", userId: adminId },
      { orgId, role: "member", userId: memberId },
      { orgId: otherOrgId, role: "admin", userId: otherAdminId },
    ],
    orgs: [orgId, otherOrgId],
  });

  const encryptionKey = Buffer.alloc(32, 7);
  const { endpoint } = await createWebhook({
    actorUserId: adminId,
    encryptionKey,
    orgId,
    payload: { url: "https://hooks.example.test/lifecycle" },
  });

  const now = new Date("2026-10-01T10:00:00.000Z");
  const messageId = crypto.randomUUID();
  await local.db.insert(messages).values({
    createdAt: now,
    deliveryMode: "test-sink",
    environment: "test",
    from: "news@example.com",
    id: messageId,
    nextAttemptAt: new Date("2026-10-01T12:00:00.000Z"),
    orgId,
    outboundProvider: "test-sink",
    scheduledAt: new Date("2026-10-01T12:00:00.000Z"),
    status: "queued",
    subject: "Scheduled note",
    textBody: "Body",
    to: ["reader@example.net"],
    updatedAt: now,
  });

  const adminPrincipal: ApiKeyPrincipal = {
    actorUserId: adminId,
    apiKeyId: crypto.randomUUID(),
    environment: "test",
    orgId,
    scopes: null,
  };
  const memberPrincipal: ApiKeyPrincipal = {
    actorUserId: memberId,
    apiKeyId: crypto.randomUUID(),
    environment: "test",
    orgId,
    scopes: null,
  };
  const otherOrgPrincipal: ApiKeyPrincipal = {
    actorUserId: otherAdminId,
    apiKeyId: crypto.randomUUID(),
    environment: "test",
    orgId: otherOrgId,
    scopes: null,
  };

  // Member gets AuthorizationError even when payload is malformed (auth before validation).
  expect(
    await rejection(
      rescheduleEmail({
        messageId,
        now,
        payload: { scheduled_at: "not-a-date" },
        principal: memberPrincipal,
      }),
    ),
  ).toBeInstanceOf(AuthorizationError);

  // Malformed UUID or cross-org / cross-environment lookup returns MESSAGE_NOT_FOUND.
  for (const [id, principal] of [
    ["not-a-uuid", adminPrincipal],
    [messageId, otherOrgPrincipal],
    [messageId, { ...adminPrincipal, environment: "live" as const }],
  ] as const) {
    const err = await rejection(
      cancelEmail({ messageId: id, now, principal }),
    );
    expect(err).toBeInstanceOf(MessageLifecycleError);
    expect((err as MessageLifecycleError).code).toBe("MESSAGE_NOT_FOUND");
  }

  // Rescheduling updates scheduledAt and nextAttemptAt, and setting null clears scheduledAt.
  const rescheduled = await rescheduleEmail({
    messageId,
    now,
    payload: { scheduled_at: "2026-10-02T09:00:00.000Z" },
    principal: adminPrincipal,
  });
  expect(rescheduled.scheduledAt?.toISOString()).toBe("2026-10-02T09:00:00.000Z");
  expect(rescheduled.nextAttemptAt?.toISOString()).toBe("2026-10-02T09:00:00.000Z");

  const immediate = await rescheduleEmail({
    messageId,
    now,
    payload: { scheduled_at: null },
    principal: adminPrincipal,
  });
  expect(immediate.scheduledAt).toBeNull();
  expect(immediate.nextAttemptAt?.toISOString()).toBe(now.toISOString());

  // Cancelling transitions status, records a cancelled event, and queues webhook delivery.
  const cancelledAt = new Date("2026-10-01T10:05:00.000Z");
  const cancelled = await cancelEmail({
    messageId,
    now: cancelledAt,
    principal: adminPrincipal,
  });
  expect(cancelled.status).toBe("cancelled");
  expect(cancelled.cancelledAt?.toISOString()).toBe(cancelledAt.toISOString());

  const messageEvents = await local.db
    .select({ type: events.type })
    .from(events)
    .where(eq(events.messageId, messageId));
  expect(messageEvents.map((row) => row.type)).toEqual(["cancelled"]);

  const deliveries = await local.db
    .select({ endpointId: webhookDeliveries.endpointId, status: webhookDeliveries.status })
    .from(webhookDeliveries)
    .where(eq(webhookDeliveries.endpointId, endpoint.id));
  expect(deliveries).toHaveLength(1);
  expect(deliveries[0].status).toBe("queued");

  // Cancelling or rescheduling an already cancelled email fails explicitly.
  const reCancel = await rejection(
    cancelEmail({ messageId, now: cancelledAt, principal: adminPrincipal }),
  );
  expect(reCancel).toBeInstanceOf(MessageLifecycleError);
  expect((reCancel as MessageLifecycleError).code).toBe("NOT_CANCELLABLE");

  const reSchedule = await rejection(
    rescheduleEmail({
      messageId,
      now: cancelledAt,
      payload: { scheduled_at: "2026-10-03T09:00:00.000Z" },
      principal: adminPrincipal,
    }),
  );
  expect(reSchedule).toBeInstanceOf(MessageLifecycleError);
  expect((reSchedule as MessageLifecycleError).code).toBe("NOT_RESCHEDULABLE");

  // NaN limits in listRequestLogs and listWebhookEvents fall back safely instead of throwing.
  const logs = await listRequestLogs({
    actorUserId: adminId,
    limit: Number.NaN,
    orgId,
  });
  expect(Array.isArray(logs)).toBe(true);
  const hookEvents = await listWebhookEvents({
    actorUserId: adminId,
    limit: Number.NaN,
    orgId,
    webhookId: endpoint.id,
  });
  expect(hookEvents).toHaveLength(1);
});

test("unsubscribe preserves stronger suppression reasons and timestamps on D1", async () => {
  const orgId = crypto.randomUUID();
  const audienceId = crypto.randomUUID();
  const contactId = crypto.randomUUID();
  const key = Buffer.alloc(32, 9);
  const complainedAt = new Date("2026-09-01T00:00:00.000Z");
  const unsubscribedAt = new Date("2026-10-01T00:00:00.000Z");

  await local.db.insert(orgs).values({ id: orgId, name: "Unsubscribe org" });
  await local.db.insert(audiences).values({
    createdAt: complainedAt,
    id: audienceId,
    name: "Readers",
    orgId,
    updatedAt: complainedAt,
  });
  await local.db.insert(contacts).values({
    audienceId,
    createdAt: complainedAt,
    email: "reader@example.net",
    id: contactId,
    orgId,
    updatedAt: complainedAt,
  });
  await local.db.insert(emailSuppressions).values({
    createdAt: complainedAt,
    email: "reader@example.net",
    orgId,
    reason: "complained",
    updatedAt: complainedAt,
  });

  const token = createUnsubscribeToken({ contactId, email: "reader@example.net", key, orgId });
  const result = await unsubscribe({ key, now: unsubscribedAt, token });
  expect(result.replayed).toBe(false);

  const [suppression] = await local.db
    .select({
      reason: emailSuppressions.reason,
      updatedAt: emailSuppressions.updatedAt,
    })
    .from(emailSuppressions)
    .where(eq(emailSuppressions.orgId, orgId));
  expect(suppression.reason).toBe("complained");
  expect(suppression.updatedAt.toISOString()).toBe(complainedAt.toISOString());
});

test("same-millisecond concurrent cancelEmail emits only one cancelled event and webhook", async () => {
  const orgId = crypto.randomUUID();
  const adminId = crypto.randomUUID();
  await seedOrgUsers(local, {
    members: [{ orgId, role: "admin", userId: adminId }],
    orgs: [orgId],
  });
  const encryptionKey = Buffer.alloc(32, 11);
  const { endpoint } = await createWebhook({
    actorUserId: adminId,
    encryptionKey,
    orgId,
    payload: { url: "https://hooks.example.test/same-ms-cancel" },
  });

  const now = new Date("2026-10-01T10:00:00.000Z");
  const cancelAt = new Date("2026-10-01T10:05:00.000Z");
  const messageId = crypto.randomUUID();
  await local.db.insert(messages).values({
    createdAt: now,
    deliveryMode: "test-sink",
    environment: "test",
    from: "news@example.com",
    id: messageId,
    nextAttemptAt: new Date("2026-10-01T12:00:00.000Z"),
    orgId,
    outboundProvider: "test-sink",
    scheduledAt: new Date("2026-10-01T12:00:00.000Z"),
    status: "queued",
    subject: "Concurrent cancel",
    textBody: "Body",
    to: ["reader@example.net"],
    updatedAt: now,
  });

  const principal: ApiKeyPrincipal = {
    actorUserId: adminId,
    apiKeyId: crypto.randomUUID(),
    environment: "test",
    orgId,
    scopes: null,
  };

  // A competing cancelEmail commits at the exact same millisecond right before
  // our mutating cancel batch runs.
  const race = interleaveBeforeNextBatch(local, async () => {
    const first = await cancelEmail({ messageId, now: cancelAt, principal });
    expect(first.status).toBe("cancelled");
  });
  try {
    const err = await rejection(
      cancelEmail({ messageId, now: cancelAt, principal }),
    );
    expect(race.fired()).toBe(true);
    expect(err).toBeInstanceOf(MessageLifecycleError);
    expect((err as MessageLifecycleError).code).toBe("NOT_CANCELLABLE");
  } finally {
    race.restore();
  }

  const cancelledEvents = await local.db
    .select({ id: events.id, type: events.type })
    .from(events)
    .where(eq(events.messageId, messageId));
  expect(cancelledEvents).toHaveLength(1);
  expect(cancelledEvents[0]?.type).toBe("cancelled");

  const deliveries = await local.db
    .select({ id: webhookDeliveries.id })
    .from(webhookDeliveries)
    .where(eq(webhookDeliveries.endpointId, endpoint.id));
  expect(deliveries).toHaveLength(1);

  // Invalid clock dates fail fast with RangeError.
  await expect(
    cancelEmail({ messageId, now: new Date("invalid"), principal }),
  ).rejects.toBeInstanceOf(RangeError);
  await expect(
    rescheduleEmail({
      messageId,
      now: new Date("invalid"),
      payload: { scheduled_at: null },
      principal,
    }),
  ).rejects.toBeInstanceOf(RangeError);

  // Message delivery overview ignores invalid date filters and sanitizes control-char search queries.
  const { getMessageDeliveryOverview } = await import("../src/lib/message-statuses");
  const overview = await getMessageDeliveryOverview({
    actorUserId: adminId,
    createdAtBefore: new Date("invalid"),
    createdAtFrom: new Date("invalid"),
    orgId,
    query: "Concurrent\r\ncancel",
  });
  expect(overview.messages.map((item) => item.id)).toContain(messageId);
});
