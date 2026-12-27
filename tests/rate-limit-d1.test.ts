import { afterEach, beforeEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { and, eq, sql } from "drizzle-orm";
import { installTestDatabase, type LocalDatabase } from "../src/db/local";
import {
  apiKeys,
  audiences,
  contacts,
  domainDkimKeys,
  domains,
  emailSuppressions,
  emailTemplates,
  messages,
  orgMembers,
  orgs,
  sendRateLimitWindows,
  users,
} from "../src/db/schema";
import { AuthorizationError } from "../src/lib/authorization";
import { generateApiKey } from "../src/lib/api-key-crypto";
import { queueEmail } from "../src/lib/messages";
import { RateLimitError, RateLimitSettingsError } from "../src/lib/rate-limit-core";
import {
  consumeSendRateLimit,
  getRateLimitSettings,
  updateRateLimitSettings,
} from "../src/lib/rate-limits";
import { interleaveBeforeNextBatch } from "./d1-test-helpers";

// createBroadcast is ported to D1 separately; its part of this proof runs once
// broadcasts.ts no longer opens interactive transactions.

let local: LocalDatabase;
beforeEach(() => {
  local = installTestDatabase();
});
afterEach(() => local.close());

const fixedNow = new Date("2026-08-24T04:05:11.000Z");
// Live SMTP credentials so the domain authorizes; nothing is actually sent.
const providerEnvironment = {
  PAPERBOY_BOUNCE_ADDRESS: "bounces@limits.example",
  SMTP_URL: "smtp://user:secret@smtp.limits.example:587",
};

async function seed() {
  const { db } = local;
  const orgId = randomUUID();
  const userId = `rate-limit-admin-${randomUUID()}`;
  const liveKeys = [generateApiKey("live"), generateApiKey("live")];
  const testKey = generateApiKey("test");
  const liveKeyIds = [randomUUID(), randomUUID()];
  const testKeyId = randomUUID();
  await db.insert(orgs).values({ id: orgId, name: "Rate-limit tenant" });
  await db.insert(users).values({
    email: `${randomUUID()}@example.com`,
    id: userId,
    name: "Rate limit admin",
    timezone: "Australia/Sydney",
  });
  await db.insert(orgMembers).values({ orgId, role: "admin", userId });
  await db.insert(apiKeys).values([
    ...liveKeys.map((key, index) => ({
      createdByUserId: userId,
      environment: "live",
      id: liveKeyIds[index],
      keyHash: key.keyHash,
      keyId: key.keyId,
      name: `Live ${index + 1}`,
      orgId,
    })),
    {
      createdByUserId: userId,
      environment: "test",
      id: testKeyId,
      keyHash: testKey.keyHash,
      keyId: testKey.keyId,
      name: "Test",
      orgId,
    },
  ]);
  const [domain] = await db
    .insert(domains)
    .values({ id: randomUUID(), name: "limits.example", orgId, status: "verified", verifiedAt: fixedNow })
    .returning({ id: domains.id });
  await db.insert(domainDkimKeys).values({
    activatedAt: fixedNow,
    dnsStatus: "matched",
    domainId: domain.id,
    encryptedPrivateKey: "integration-only",
    publicKey: "integration-only",
    selector: "pb-rate-limit-test",
    status: "active",
  });
  await updateRateLimitSettings({
    actorUserId: userId,
    now: fixedNow,
    orgId,
    payload: { live_limit_per_minute: 5, test_limit_per_minute: 10 },
  });
  return { liveKeyIds, orgId, testKeyId, userId };
}

const livePayload = (index: number) => ({
  from: "PaperBoy <news@limits.example>",
  subject: `Live parallel ${index}`,
  text: "Rate-limit acceptance proof.",
  to: `reader-${index}@example.net`,
});

test("parallel live and test sends share exact per-org caps", async () => {
  const { db } = local;
  const { liveKeyIds, orgId, testKeyId, userId } = await seed();

  const configured = await getRateLimitSettings({ actorUserId: userId, orgId });
  expect(configured.liveLimitPerMinute).toBe(5);
  expect(configured.testLimitPerMinute).toBe(10);
  expect(configured.updatedAt.toISOString()).toBe(fixedNow.toISOString());
  await expect(
    updateRateLimitSettings({
      actorUserId: userId,
      orgId,
      payload: { live_limit_per_minute: 10, test_limit_per_minute: 10 },
    }),
  ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });

  const liveResults = await Promise.allSettled(
    Array.from({ length: 12 }, (_, index) =>
      queueEmail({
        idempotencyKey: `live-parallel-${index}`,
        payload: livePayload(index),
        principal: {
          actorUserId: userId,
          apiKeyId: liveKeyIds[index % liveKeyIds.length],
          environment: "live",
          orgId,
          scopes: null,
        },
        rateLimitNow: fixedNow,
        providerEnvironment,
      }),
    ),
  );
  const liveRejected = liveResults.filter((result) => result.status === "rejected");
  expect(liveResults.filter((result) => result.status === "fulfilled")).toHaveLength(5);
  expect(liveRejected).toHaveLength(7);
  for (const result of liveRejected) {
    const reason = (result as PromiseRejectedResult).reason;
    expect(reason).toBeInstanceOf(RateLimitError);
    expect(reason.environment).toBe("live");
    expect(reason.limit).toBe(5);
    expect(reason.retryAfterSeconds).toBe(49);
  }

  // Idempotent replays do not consume the exhausted window.
  const replayIndex = liveResults.findIndex((result) => result.status === "fulfilled");
  const replay = await queueEmail({
    idempotencyKey: `live-parallel-${replayIndex}`,
    payload: livePayload(replayIndex),
    principal: {
      actorUserId: userId,
      apiKeyId: liveKeyIds[replayIndex % liveKeyIds.length],
      environment: "live",
      orgId,
      scopes: null,
    },
    rateLimitNow: fixedNow,
        providerEnvironment,
  });
  expect(replay.replayed).toBe(true);

  const testResults = await Promise.allSettled(
    Array.from({ length: 12 }, (_, index) =>
      queueEmail({
        payload: {
          from: "sandbox@example.com",
          subject: `Test parallel ${index}`,
          text: "Separate higher test window.",
          to: `sandbox-${index}@example.net`,
        },
        principal: { actorUserId: userId, apiKeyId: testKeyId, environment: "test", orgId, scopes: null },
        rateLimitNow: fixedNow,
        providerEnvironment,
      }),
    ),
  );
  expect(testResults.filter((result) => result.status === "fulfilled")).toHaveLength(10);
  expect(testResults.filter((result) => result.status === "rejected")).toHaveLength(2);

  const stored = await db
    .select({ deliveryMode: messages.deliveryMode, environment: messages.environment })
    .from(messages)
    .where(eq(messages.orgId, orgId));
  expect(stored.filter((message) => message.environment === "live")).toHaveLength(5);
  expect(stored.filter((message) => message.environment === "test")).toHaveLength(10);
  expect(
    stored.filter((message) => message.environment === "live" && message.deliveryMode === "live"),
  ).toHaveLength(5);
  const counters = await db
    .select({ acceptedCount: sendRateLimitWindows.acceptedCount, environment: sendRateLimitWindows.environment })
    .from(sendRateLimitWindows)
    .where(eq(sendRateLimitWindows.orgId, orgId));
  expect(counters.map((counter) => [counter.environment, counter.acceptedCount]).sort()).toEqual([
    ["live", 5],
    ["test", 10],
  ]);

  // A new minute resets the window.
  const nextMinute = await queueEmail({
    payload: livePayload(99),
    principal: { actorUserId: userId, apiKeyId: liveKeyIds[0], environment: "live", orgId, scopes: null },
    rateLimitNow: new Date(fixedNow.getTime() + 60_000),
    providerEnvironment,
  });
  expect(nextMinute.replayed).toBe(false);
  const [live] = await db
    .select({ acceptedCount: sendRateLimitWindows.acceptedCount })
    .from(sendRateLimitWindows)
    .where(and(eq(sendRateLimitWindows.orgId, orgId), eq(sendRateLimitWindows.environment, "live")));
  expect(live.acceptedCount).toBe(1);
});

test("a window filled between the pre-check and the batch rejects without writing", async () => {
  const { db } = local;
  const { liveKeyIds, orgId, userId } = await seed();
  for (let index = 0; index < 4; index += 1) {
    await queueEmail({
      payload: livePayload(index),
      principal: { actorUserId: userId, apiKeyId: liveKeyIds[0], environment: "live", orgId, scopes: null },
      rateLimitNow: fixedNow,
        providerEnvironment,
    });
  }
  // The fifth slot is taken by a concurrent sender after this call's pre-check.
  const race = interleaveBeforeNextBatch(local, async () => {
    await consumeSendRateLimit({ environment: "live", now: fixedNow, orgId });
  });
  try {
    await expect(
      queueEmail({
        idempotencyKey: "raced",
        payload: livePayload(5),
        principal: { actorUserId: userId, apiKeyId: liveKeyIds[0], environment: "live", orgId, scopes: null },
        rateLimitNow: fixedNow,
        providerEnvironment,
      }),
    ).rejects.toBeInstanceOf(RateLimitError);
    expect(race.fired()).toBe(true);
  } finally {
    race.restore();
  }
  expect(
    await db.select({ id: messages.id }).from(messages).where(eq(messages.orgId, orgId)),
  ).toHaveLength(4);
  const [counter] = await db
    .select({ acceptedCount: sendRateLimitWindows.acceptedCount })
    .from(sendRateLimitWindows)
    .where(eq(sendRateLimitWindows.orgId, orgId));
  expect(counter.acceptedCount).toBe(5);
});

test("a suppression added between the pre-check and the batch blocks the send and its count", async () => {
  const { db } = local;
  const { liveKeyIds, orgId, userId } = await seed();
  const race = interleaveBeforeNextBatch(local, async () => {
    await db.insert(emailSuppressions).values({ email: "reader-1@example.net", orgId, reason: "manual" });
  });
  try {
    await expect(
      queueEmail({
        payload: livePayload(1),
        principal: { actorUserId: userId, apiKeyId: liveKeyIds[0], environment: "live", orgId, scopes: null },
        rateLimitNow: fixedNow,
        providerEnvironment,
      }),
    ).rejects.toMatchObject({ code: "RECIPIENT_SUPPRESSED" });
  } finally {
    race.restore();
  }
  expect(await db.select().from(messages).where(eq(messages.orgId, orgId))).toHaveLength(0);
  expect(
    await db.select().from(sendRateLimitWindows).where(eq(sendRateLimitWindows.orgId, orgId)),
  ).toHaveLength(0);
});

test("rate-limit settings validate the merged result and require membership", async () => {
  const { userId, orgId } = await seed();
  await expect(
    updateRateLimitSettings({ actorUserId: "stranger", orgId, payload: { live_limit_per_minute: 1 } }),
  ).rejects.toBeInstanceOf(RateLimitSettingsError);
  // Only the live override changes; the stored test override (10) is merged.
  await expect(
    updateRateLimitSettings({ actorUserId: userId, orgId, payload: { live_limit_per_minute: 10 } }),
  ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
  const cleared = await updateRateLimitSettings({
    actorUserId: userId,
    orgId,
    payload: { live_limit_per_minute: null, test_limit_per_minute: null },
  });
  expect(cleared.liveOverridePerMinute).toBeNull();
  expect(cleared.testOverridePerMinute).toBeNull();
  expect(cleared.liveLimitPerMinute).toBe(cleared.defaultLiveLimitPerMinute);
  // The compare-and-set update matches NULL overrides too.
  const set = await updateRateLimitSettings({ actorUserId: userId, orgId, payload: { live_limit_per_minute: 7 } });
  expect(set.liveOverridePerMinute).toBe(7);
  const [row] = await local.db
    .select({ live: orgs.liveRateLimitPerMinute })
    .from(orgs)
    .where(sql`${orgs.id} = ${orgId}`);
  expect(row.live).toBe(7);

  // Demoting the actor between the initial read and the write batch rejects without writing.
  const race = interleaveBeforeNextBatch(local, async () => {
    await local.db
      .update(orgMembers)
      .set({ role: "member" })
      .where(and(eq(orgMembers.orgId, orgId), eq(orgMembers.userId, userId)));
  });
  try {
    await expect(
      updateRateLimitSettings({ actorUserId: userId, orgId, payload: { live_limit_per_minute: 9 } }),
    ).rejects.toBeInstanceOf(AuthorizationError);
    expect(race.fired()).toBe(true);
  } finally {
    race.restore();
  }
  const [unchanged] = await local.db
    .select({ live: orgs.liveRateLimitPerMinute })
    .from(orgs)
    .where(eq(orgs.id, orgId));
  expect(unchanged?.live).toBe(7);
});

test("a capped broadcast is scheduled for the next window", async () => {
  const { db } = local;
  const { liveKeyIds, orgId, userId } = await seed();
  const { createBroadcast } = await import("../src/lib/broadcasts");
  for (let index = 0; index < 5; index += 1) {
    await queueEmail({
      payload: livePayload(index),
      principal: { actorUserId: userId, apiKeyId: liveKeyIds[0], environment: "live", orgId, scopes: null },
      rateLimitNow: fixedNow,
        providerEnvironment,
    });
  }
  const [audience] = await db.insert(audiences).values({ name: "Capped broadcast", orgId }).returning({ id: audiences.id });
  await db.insert(contacts).values({
    audienceId: audience.id,
    orgId,
    email: "broadcast-reader@example.net",
    name: "Broadcast reader",
  });
  const [template] = await db
    .insert(emailTemplates)
    .values({
      name: "Capped broadcast",
      orgId,
      status: "published",
      publishedAt: fixedNow,
      publishedVersion: 1,
      requiredVariables: ["name"],
      subject: "Hello {{name}}",
      textBody: "Body for {{name}}",
    })
    .returning({ id: emailTemplates.id });
  const cappedBroadcast = await createBroadcast(
    {
      payload: {
        audience_id: audience.id,
        from: "news@limits.example",
        name: "Capped broadcast",
        template_id: template.id,
      },
      principal: { actorUserId: userId, apiKeyId: liveKeyIds[0], environment: "live", orgId, scopes: null },
    } as never,
    {
      now: () => fixedNow,
      queue: (input: Parameters<typeof queueEmail>[0]) => queueEmail({ ...input, providerEnvironment, rateLimitNow: fixedNow }),
      unsubscribeUrl: () => "https://paperboy.example/unsubscribe?token=test",
    } as never,
  );
  expect(cappedBroadcast.status).toBe("scheduled");
  expect(cappedBroadcast.scheduledFor?.toISOString()).toBe(new Date(fixedNow.getTime() + 49_000).toISOString());
  expect(cappedBroadcast.pausedAt).toBeNull();
  expect(cappedBroadcast.progress.pending).toBe(1);
  expect(cappedBroadcast.progress.failed).toBe(0);
  expect(cappedBroadcast.progress.queued).toBe(0);
});

test("an operator's new default does not stop an organisation that set its own limit", async () => {
  const previous = process.env.PAPERBOY_TEST_RATE_LIMIT_PER_MINUTE;
  const orgId = randomUUID();
  const actorUserId = randomUUID();
  await local.db.insert(orgs).values({ id: orgId, name: "Busy" });
  await local.db.insert(users).values({ email: "busy@example.com", id: actorUserId, name: "Busy" });
  await local.db.insert(orgMembers).values({ orgId, role: "owner", userId: actorUserId });
  await updateRateLimitSettings({ actorUserId, orgId, payload: { live_limit_per_minute: 500 } });
  try {
    process.env.PAPERBOY_TEST_RATE_LIMIT_PER_MINUTE = "300";
    // The Organization page shows this, and would not open without it.
    expect(await getRateLimitSettings({ actorUserId, orgId })).toMatchObject({
      liveLimitPerMinute: 500,
      testLimitPerMinute: 501,
      testOverridePerMinute: null,
    });
    const { id } = await queueEmail({
      payload: { from: "a@example.org", subject: "S", text: "Hi", to: "b@example.net" },
      principal: { actorUserId, apiKeyId: null, environment: "test", orgId, scopes: null },
    });
    expect(id).toBeString();
    // Setting limits in the wrong order is still refused.
    await expect(
      updateRateLimitSettings({ actorUserId, orgId, payload: { test_limit_per_minute: 400 } }),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
  } finally {
    if (previous === undefined) delete process.env.PAPERBOY_TEST_RATE_LIMIT_PER_MINUTE;
    else process.env.PAPERBOY_TEST_RATE_LIMIT_PER_MINUTE = previous;
  }
});
