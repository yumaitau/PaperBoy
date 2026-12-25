import { afterEach, beforeEach, expect, test } from "bun:test";
import { and, eq } from "drizzle-orm";
import type { LocalDatabase } from "../src/db/local";
import { messages, orgMembers } from "../src/db/schema";
import { AuthorizationError } from "../src/lib/authorization";
import { dispatchQueuedOrganizationMessages } from "../src/lib/queued-delivery";
import {
  installD1TestDatabase,
  interleaveBeforeNextBatch,
  seedOrgUsers,
} from "./d1-test-helpers";

let local: LocalDatabase;

beforeEach(() => {
  local = installD1TestDatabase();
});

afterEach(() => {
  local.close();
});

test("dispatchQueuedOrganizationMessages enforces limit, excludes future schedules, and fails closed on concurrent actor demotion", async () => {
  const { db } = local;
  const orgId = crypto.randomUUID();
  const adminId = crypto.randomUUID();
  const memberId = crypto.randomUUID();
  await seedOrgUsers(local, {
    members: [
      { orgId, role: "admin", userId: adminId },
      { orgId, role: "member", userId: memberId },
    ],
    orgs: [orgId],
  });

  const now = new Date();
  const pastAttempt = new Date(now.getTime() - 60_000);
  const futureSchedule = new Date(now.getTime() + 60 * 60_000);
  const dueIds = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
  const futureId = crypto.randomUUID();

  const rows: Array<typeof messages.$inferInsert> = [
    ...dueIds.map(
      (id, index): typeof messages.$inferInsert => ({
        createdAt: new Date(pastAttempt.getTime() + index * 1_000),
        deliveryMode: "test-sink",
        environment: "test",
        from: "news@example.com",
        id,
        nextAttemptAt: new Date(pastAttempt.getTime() + index * 1_000),
        orgId,
        outboundProvider: "test-sink",
        status: "queued",
        subject: `Due ${index + 1}`,
        textBody: "Body",
        to: ["reader@example.net"],
        updatedAt: pastAttempt,
      }),
    ),
    {
      createdAt: pastAttempt,
      deliveryMode: "test-sink" as const,
      environment: "test" as const,
      from: "news@example.com",
      id: futureId,
      nextAttemptAt: futureSchedule,
      orgId,
      outboundProvider: "test-sink" as const,
      scheduledAt: futureSchedule,
      status: "queued" as const,
      subject: "Future",
      textBody: "Body",
      to: ["reader@example.net"],
      updatedAt: pastAttempt,
    },
  ];
  await db.insert(messages).values(rows);

  // 1. Member is rejected before touching any rows or enqueuing jobs.
  const memberEnqueued: string[] = [];
  await expect(
    dispatchQueuedOrganizationMessages({
      actorUserId: memberId,
      enqueue: async (id) => void memberEnqueued.push(id),
      limit: 2,
      orgId,
    }),
  ).rejects.toBeInstanceOf(AuthorizationError);
  expect(memberEnqueued).toHaveLength(0);

  // 2. Concurrent actor demotion before write batch updates zero rows and enqueues nothing.
  const raceEnqueued: string[] = [];
  const race = interleaveBeforeNextBatch(local, async () => {
    await db
      .update(orgMembers)
      .set({ role: "member" })
      .where(and(eq(orgMembers.orgId, orgId), eq(orgMembers.userId, adminId)));
  });
  try {
    await expect(
      dispatchQueuedOrganizationMessages({
        actorUserId: adminId,
        enqueue: async (id) => void raceEnqueued.push(id),
        limit: 2,
        orgId,
      }),
    ).rejects.toBeInstanceOf(AuthorizationError);
  } finally {
    race.restore();
  }
  expect(race.fired()).toBe(true);
  expect(raceEnqueued).toHaveLength(0);
  const afterRace = await db
    .select({ id: messages.id, updatedAt: messages.updatedAt })
    .from(messages)
    .where(eq(messages.orgId, orgId));
  expect(afterRace.every((row) => row.updatedAt.getTime() === pastAttempt.getTime())).toBe(true);

  // 3. Restored admin dispatches bounded slice and reports remaining due count (excluding future scheduled row).
  await db
    .update(orgMembers)
    .set({ role: "admin" })
    .where(and(eq(orgMembers.orgId, orgId), eq(orgMembers.userId, adminId)));
  const enqueued: string[] = [];
  const dispatched = await dispatchQueuedOrganizationMessages({
    actorUserId: adminId,
    enqueue: async (id) => void enqueued.push(id),
    limit: 2,
    orgId,
  });
  expect(dispatched).toEqual({ dispatched: 2, remaining: 1 });
  expect(enqueued).toEqual(dueIds.slice(0, 2));

  // 4. Empty-string actorUserId fails closed instead of bypassing authorization.
  const emptyActorEnqueued: string[] = [];
  await expect(
    dispatchQueuedOrganizationMessages({
      actorUserId: "",
      enqueue: async (id) => void emptyActorEnqueued.push(id),
      limit: 2,
      orgId,
    }),
  ).rejects.toBeInstanceOf(AuthorizationError);
  expect(emptyActorEnqueued).toHaveLength(0);
});
