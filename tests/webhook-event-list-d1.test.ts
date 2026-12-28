import { afterEach, beforeEach, expect, test } from "bun:test";
import { and, eq, gte } from "drizzle-orm";
import type { LocalDatabase } from "../src/db/local";
import { orgMembers, receivedEmails, webhookDeliveries, webhookEndpoints } from "../src/db/schema";
import { flushJobDispatches, setJobQueueProducer, type JobMessage } from "../src/lib/job-queue";
import {
  countFailedWebhookEvents,
  getWebhookHealth,
  listWebhookEvents,
  REPLAY_FAILED_LIMIT,
  replayFailedWebhookEvents,
} from "../src/lib/webhooks";
import { WEBHOOK_RETRY_DELAYS_MS } from "../src/lib/webhook-worker-core";
import { installD1TestDatabase, seedOrgUsers } from "./d1-test-helpers";

const orgId = crypto.randomUUID();
const otherOrgId = crypto.randomUUID();
const actorUserId = crypto.randomUUID();
const outsiderId = crypto.randomUUID();
const webhookId = crypto.randomUUID();
const otherWebhookId = crypto.randomUUID();
let local: LocalDatabase;

beforeEach(async () => {
  local = installD1TestDatabase();
  await seedOrgUsers(local, {
    members: [
      { orgId, role: "admin", userId: actorUserId },
      { orgId: otherOrgId, role: "admin", userId: outsiderId },
    ],
    orgs: [orgId, otherOrgId],
  });
  await local.db.insert(webhookEndpoints).values(
    [webhookId, otherWebhookId].map((id) => ({
      encryptedSecret: "x".repeat(64),
      id,
      orgId,
      url: `https://hooks.example.com/${id}`,
    })),
  );
  // 350 inbound notices. Every third one failed, and four share each instant.
  const id = (prefix: string) => `printf('${prefix}-0000-4000-8000-%012d', value)`;
  const numbers = "with recursive n(value) as (select 0 union all select value + 1 from n where value < 349)";
  local.sqlite.query(`
    ${numbers} insert into received_emails (id, org_id, "from", "to", subject, text, content_sha256)
      select ${id("aaaaaaaa")}, '${orgId}', 'a@example.net', '["b@example.com"]', 'Hi', 'Hi', printf('%064d', value) from n
  `).run();
  local.sqlite.query(`
    ${numbers} insert into webhook_deliveries
      (id, org_id, endpoint_id, received_email_id, encrypted_secret, url, body, status, delivered_at, failed_at, failure_reason, created_at)
      select ${id("bbbbbbbb")}, '${orgId}', '${webhookId}', ${id("aaaaaaaa")}, '${"x".repeat(64)}', 'https://hooks.example.com/', '{}',
        iif(value % 3 = 0, 'failed', 'delivered'), iif(value % 3 = 0, null, 1),
        iif(value % 3 = 0, 1, null), iif(value % 3 = 0, 'Down', null), 1000 * (value / 4) from n
  `).run();
});
afterEach(() => local.close());

const list = (filter: Partial<Parameters<typeof listWebhookEvents>[0]> = {}) =>
  listWebhookEvents({ actorUserId, orgId, webhookId, ...filter });

async function every(filter: { limit?: number; status?: string }): Promise<string[]> {
  const ids: string[] = [];
  for (;;) {
    const page = await list({ ...filter, after: ids.at(-1) });
    ids.push(...page.map((event) => event.id));
    if (page.length < (filter.limit ?? 100)) return ids;
  }
}

test("every failed delivery can be found after an outage", async () => {
  const failed = await every({ status: "failed" });
  expect(failed).toHaveLength(117);
  expect(new Set(failed).size).toBe(117);
  expect((await list({ status: "failed" })).every((event) => event.status === "failed")).toBe(true);
  expect(await list({ status: "queued" })).toEqual([]);
});

test("older deliveries follow newer ones without gaps or repeats", async () => {
  const all = await every({ limit: 7 });
  expect(all).toHaveLength(350);
  expect(all).toEqual([...all].sort().reverse());
});

test("a filter that cannot match is refused", async () => {
  const [{ id: newest }] = await list({ limit: 1 });
  const refused = { code: "INVALID_LIST_FILTER" };
  await expect(list({ status: "lost" })).rejects.toMatchObject(refused);
  await expect(list({ after: crypto.randomUUID() })).rejects.toMatchObject(refused);
  await expect(list({ after: newest, status: "lost" })).rejects.toMatchObject(refused);
  // A delivery of another webhook does not mark a place in this one.
  await expect(list({ after: newest, webhookId: otherWebhookId })).rejects.toMatchObject(refused);
  await expect(
    list({ actorUserId: outsiderId, after: newest, orgId: otherOrgId }),
  ).rejects.toMatchObject({ code: "WEBHOOK_NOT_FOUND" });
  await expect(list({ actorUserId: outsiderId, after: newest })).rejects.toThrow();
});

test("an event being retried counts as a problem before it has failed for good", async () => {
  // The newest event was accepted; make it one that the endpoint has just refused.
  const [newest] = await list({ limit: 1 });
  const nextAttemptAt = new Date(2_000_000);
  await local.db
    .update(webhookDeliveries)
    .set({ deliveredAt: null, failureReason: "Webhook endpoint returned 503.", nextAttemptAt, status: "queued" })
    .where(eq(webhookDeliveries.id, newest!.id));

  const refused = await list({ refusedOnly: true });
  expect(refused[0]).toMatchObject({ id: newest!.id, nextAttemptAt, status: "queued" });
  expect(refused.slice(1).every((event) => event.status === "failed")).toBe(true);

  // Events happened at 0 to 87 seconds; the window reaches back to second 80.
  const now = new Date(80_000 + 24 * 60 * 60 * 1000);
  await local.db
    .update(webhookDeliveries)
    .set({ deliveredAt: now })
    .where(and(eq(webhookDeliveries.status, "delivered"), gte(webhookDeliveries.createdAt, new Date(80_000))));
  const health = await getWebhookHealth({ actorUserId, now, orgId });
  const recent = (await list()).filter((event) => event.createdAt.getTime() >= 80_000);
  expect(health.get(webhookId)).toEqual({
    accepted: recent.filter((event) => event.status === "delivered").length,
    failed: recent.filter((event) => event.status === "failed").length,
    lastAcceptedAt: now,
    retrying: 1,
  });
  expect(health.has(otherWebhookId)).toBe(false);
  expect(await getWebhookHealth({ actorUserId: outsiderId, orgId: otherOrgId })).toEqual(new Map());
  await expect(getWebhookHealth({ actorUserId: outsiderId, orgId })).rejects.toMatchObject({
    code: "MEMBERSHIP_REQUIRED",
  });
});

test("everything that failed in an outage goes out again, oldest first", async () => {
  const jobs: JobMessage[] = [];
  setJobQueueProducer({ send: async (job) => void jobs.push(job) });
  try {
    const actor = { actorUserId, orgId, webhookId };
    const failed = (await every({ status: "failed" })).reverse();
    expect(await countFailedWebhookEvents(actor)).toEqual({ events: 117, oldest: new Date(0) });
    expect(await replayFailedWebhookEvents(actor)).toEqual({ remaining: 0, replayed: 117 });
    await flushJobDispatches();
    expect(jobs.map((job) => job.kind === "webhook" && job.deliveryId).sort()).toEqual(failed.sort());
    // They start afresh, and nothing that had been accepted goes twice.
    const waiting = await list({ status: "queued" });
    expect(waiting.every((event) => event.attemptCount === 0 && event.failureReason === null)).toBe(true);
    expect(await every({ status: "delivered" })).toHaveLength(233);
    expect(await replayFailedWebhookEvents(actor)).toEqual({ remaining: 0, replayed: 0 });
  } finally {
    setJobQueueProducer(null);
  }
});

test("a very long outage is sent again in parts, from the oldest", async () => {
  const count = REPLAY_FAILED_LIMIT + 5;
  const numbers = `with recursive n(value) as (select 0 union all select value + 1 from n where value < ${count - 1})`;
  local.sqlite.query(`
    ${numbers} insert into received_emails (id, org_id, "from", "to", subject, text, content_sha256)
      select printf('cccccccc-0000-4000-8000-%012d', value), '${orgId}', 'a@example.net', '["b@example.com"]', 'Hi', 'Hi', printf('%064d', 1000 + value) from n
  `).run();
  local.sqlite.query(`
    ${numbers} insert into webhook_deliveries
      (id, org_id, endpoint_id, received_email_id, encrypted_secret, url, body, status, failed_at, failure_reason, created_at)
      select printf('dddddddd-0000-4000-8000-%012d', value), '${orgId}', '${otherWebhookId}',
        printf('cccccccc-0000-4000-8000-%012d', value), '${"x".repeat(64)}', 'https://hooks.example.com/', '{}', 'failed', 1, 'Down', 1000 * value from n
  `).run();

  const actor = { actorUserId, orgId, webhookId: otherWebhookId };
  expect(await replayFailedWebhookEvents(actor)).toEqual({ remaining: 5, replayed: REPLAY_FAILED_LIMIT });
  const left = await list({ status: "failed", webhookId: otherWebhookId });
  expect(left.map((event) => event.createdAt.getTime() / 1000)).toEqual([1004, 1003, 1002, 1001, 1000]);
  expect(await replayFailedWebhookEvents(actor)).toEqual({ remaining: 0, replayed: 5 });
  // The other endpoint's failures are its own.
  expect(await countFailedWebhookEvents({ actorUserId, orgId, webhookId })).toMatchObject({ events: 117 });
});

test("failed events go out again only for someone who may, and to an endpoint that is on", async () => {
  const again = (change: Partial<Parameters<typeof replayFailedWebhookEvents>[0]>) =>
    replayFailedWebhookEvents({ actorUserId, orgId, webhookId, ...change });
  await expect(again({ actorUserId: outsiderId })).rejects.toMatchObject({ code: "MEMBERSHIP_REQUIRED" });
  await expect(again({ actorUserId: outsiderId, orgId: otherOrgId })).rejects.toMatchObject({
    code: "WEBHOOK_NOT_FOUND",
  });
  await local.db.update(webhookEndpoints).set({ enabled: false });
  await expect(again({})).rejects.toMatchObject({ code: "ENDPOINT_DISABLED" });
  await local.db.update(webhookEndpoints).set({ enabled: true });
  await local.db.update(orgMembers).set({ role: "member" }).where(eq(orgMembers.userId, actorUserId));
  await expect(again({})).rejects.toThrow();
  const rows = await local.db.select({ status: webhookDeliveries.status }).from(webhookDeliveries);
  expect(rows.filter(({ status }) => status === "failed")).toHaveLength(117);
});

test("an event that failed today after all its attempts counts today, however old it is", async () => {
  const now = new Date("2026-12-29T00:00:00Z");
  const hoursAgo = (hours: number) => new Date(now.getTime() - hours * 60 * 60_000);
  const lastTry = WEBHOOK_RETRY_DELAYS_MS.reduce((sum, delay) => sum + delay, 0);
  const row = async (createdAt: Date, state: object) => {
    const receivedEmailId = crypto.randomUUID();
    await local.db.insert(receivedEmails).values({
      contentSha256: receivedEmailId.replaceAll("-", "").repeat(2),
      from: "a@example.net",
      id: receivedEmailId,
      orgId,
      subject: "Hi",
      textBody: "Hi",
      to: ["b@example.com"],
    });
    await local.db.insert(webhookDeliveries).values({
      body: "{}",
      createdAt,
      encryptedSecret: "x".repeat(64),
      endpointId: otherWebhookId,
      orgId,
      receivedEmailId,
      url: "https://hooks.example.com/",
      ...state,
    });
  };
  const health = async () => (await getWebhookHealth({ actorUserId, now, orgId })).get(otherWebhookId);
  // Of yesterday's outage only what is still being tried, or was given up today, is news.
  await row(hoursAgo(25), { deliveredAt: hoursAgo(25), status: "delivered" });
  await row(hoursAgo(25), { failedAt: hoursAgo(25), failureReason: "Refused", status: "failed" });
  expect(await health()).toBeUndefined();
  await row(new Date(now.getTime() - lastTry), { failedAt: now, failureReason: "Down", status: "failed" });
  await row(hoursAgo(25), { failureReason: "Down", status: "queued" });
  expect(await health()).toMatchObject({ accepted: 0, failed: 1, retrying: 1 });
  await local.db.delete(webhookDeliveries).where(eq(webhookDeliveries.endpointId, otherWebhookId));
  await row(hoursAgo(30), { deliveredAt: hoursAgo(1), status: "delivered" });
  await row(hoursAgo(45), { deliveredAt: hoursAgo(45), status: "delivered" });
  expect(await health()).toMatchObject({ accepted: 1, failed: 0, lastAcceptedAt: hoursAgo(1) });
  await local.db.delete(webhookDeliveries).where(eq(webhookDeliveries.endpointId, otherWebhookId));
  await row(hoursAgo(0), {});
  expect(await health()).toMatchObject({ accepted: 0, failed: 0, retrying: 0 });
});
