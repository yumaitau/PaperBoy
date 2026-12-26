import { afterEach, beforeEach, expect, test } from "bun:test";
import type { LocalDatabase } from "../src/db/local";
import { broadcasts } from "../src/db/schema";
import { listBroadcastRecipients } from "../src/lib/broadcasts";
import { installD1TestDatabase, seedOrgUsers } from "./d1-test-helpers";

const RECIPIENTS = 2_500;
const orgId = crypto.randomUUID();
const actorUserId = crypto.randomUUID();
const broadcastId = crypto.randomUUID();
let local: LocalDatabase;

beforeEach(async () => {
  local = installD1TestDatabase();
  await seedOrgUsers(local, {
    members: [{ orgId, role: "admin", userId: actorUserId }],
    orgs: [orgId],
  });
  await local.db.insert(broadcasts).values({
    createdByUserId: actorUserId,
    environment: "test",
    from: "news@example.com",
    id: broadcastId,
    name: "Digest",
    orgId,
    status: "completed",
    templateName: "Digest",
    templateSubject: "News",
    templateText: "News",
  });
  // Everyone was sent to; every 10th address bounced, alternating in kind.
  const id = (prefix: string) => `printf('${prefix}-0000-4000-8000-%012d', value)`;
  const numbers = `with recursive n(value) as (select 0 union all select value + 1 from n where value < ${RECIPIENTS - 1})`;
  local.sqlite.exec(`
    ${numbers} insert into messages
      (id, org_id, "from", "to", subject, text, environment, delivery_mode, outbound_provider, status, sent_at)
      select ${id("aaaaaaaa")}, '${orgId}', 'news@example.com', json_array('r' || value || '@example.net'),
        'News', 'News', 'test', 'test-sink', 'test-sink', 'sent', 1 from n;
    ${numbers} insert into broadcast_recipients
      (id, broadcast_id, position, email, status, message_id, processed_at)
      select ${id("bbbbbbbb")}, '${broadcastId}', value, 'r' || value || '@example.net', 'queued', ${id("aaaaaaaa")}, 1 from n;
    ${numbers} insert into events (id, message_id, sequence, type, data, created_at)
      select ${id("cccccccc")}, ${id("aaaaaaaa")}, value, 'bounced',
        json_object('bounce_type', iif(value % 20 = 0, 'permanent', 'transient')), 1
      from n where value % 10 = 0;
  `);
});
afterEach(() => local.close());

const list = (filter: Partial<Parameters<typeof listBroadcastRecipients>[0]> = {}) =>
  listBroadcastRecipients({ actorUserId, broadcastId, orgId, ...filter });

async function every(filter: Parameters<typeof list>[0]): Promise<number[]> {
  const positions: number[] = [];
  for (;;) {
    const page = await list({ ...filter, after: positions.at(-1) });
    positions.push(...page.map((recipient) => recipient.position));
    if (page.length < (filter?.limit ?? 100)) return positions;
  }
}

test("a filter reaches every recipient of a large broadcast", async () => {
  const bounced = await every({ type: "bounced" });
  expect(bounced).toEqual(Array.from({ length: 250 }, (_, index) => index * 10));
  const permanent = await every({ bounceType: "permanent", limit: 30 });
  expect(permanent).toEqual(Array.from({ length: 125 }, (_, index) => index * 20));
  expect((await list({ after: 2_400, bounceType: "transient" })).map((row) => row.email)).toEqual([
    "r2410@example.net",
    "r2430@example.net",
    "r2450@example.net",
    "r2470@example.net",
    "r2490@example.net",
  ]);
  expect(await list({ type: "opened" })).toEqual([]);
});

test("paging without a filter covers everyone once", async () => {
  expect(await every({})).toEqual(Array.from({ length: RECIPIENTS }, (_, index) => index));
  expect(await list({ after: RECIPIENTS })).toEqual([]);
});

test("a position that is not one is refused, not treated as the first page", async () => {
  for (const after of [Number.NaN, -1, 1.5]) {
    await expect(list({ after })).rejects.toMatchObject({
      code: "VALIDATION_ERROR",
      issues: [{ field: "after" }],
    });
  }
});
