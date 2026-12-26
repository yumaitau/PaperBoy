import { afterEach, beforeEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import type { LocalDatabase } from "../src/db/local";
import { webhookDeliveries, webhookEndpoints } from "../src/db/schema";
import { getWebhookHealth, listWebhookEvents } from "../src/lib/webhooks";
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
  const health = await getWebhookHealth({ actorUserId, now, orgId });
  const recent = (await list()).filter((event) => event.createdAt.getTime() >= 80_000);
  expect(health.get(webhookId)).toEqual({
    accepted: recent.filter((event) => event.status === "delivered").length,
    failed: recent.filter((event) => event.status === "failed").length,
    lastAcceptedAt: new Date(1),
    retrying: 1,
  });
  expect(health.has(otherWebhookId)).toBe(false);
  expect(await getWebhookHealth({ actorUserId: outsiderId, orgId: otherOrgId })).toEqual(new Map());
  await expect(getWebhookHealth({ actorUserId: outsiderId, orgId })).rejects.toMatchObject({
    code: "MEMBERSHIP_REQUIRED",
  });
});
