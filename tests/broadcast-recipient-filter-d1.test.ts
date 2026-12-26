import { afterEach, beforeEach, expect, test } from "bun:test";
import type { LocalDatabase } from "../src/db/local";
import {
  broadcastRecipients,
  broadcasts,
  contacts,
  emailSuppressions,
  events,
  messages,
} from "../src/db/schema";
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

test("each filter lists exactly the recipients it is true of", async () => {
  local.sqlite.exec(`delete from broadcast_recipients; delete from events; delete from messages`);
  const kinds = ["delivered", "opened", "clicked", "bounced", "complained"] as const;
  const states = ["none", "queued", "sending", "sent", "failed", "cancelled"] as const;
  /** What is true of each address, kept apart from the database. */
  const truth = new Map<string, Set<string>>();
  let position = 0;
  let mixed = 7;
  const chance = (outOf: number) => (mixed = (mixed * 1_103_515_245 + 12_345) % 2_147_483_648) % outOf === 0;
  for (const state of states) {
    for (let copy = 0; copy < 12; copy += 1) {
      const email = `${state}${copy}@example.net`;
      const facts = new Set<string>();
      let messageId: string | null = null;
      if (state !== "none") {
        const at = new Date(1_000);
        const [message] = await local.db
          .insert(messages)
          .values({
            environment: "test",
            from: "news@example.com",
            orgId,
            status: state,
            subject: "News",
            textBody: "News",
            to: [email],
            ...(state === "sent" && { sentAt: at }),
            ...(state === "failed" && { failedAt: at, failureReason: "No" }),
            ...(state === "cancelled" && { cancelledAt: at }),
            ...(state === "sending" && { attemptCount: 1, lastAttemptAt: at, leaseExpiresAt: at, workerId: "w" }),
          })
          .returning();
        messageId = message.id;
        if (state === "sent") facts.add("sent");
        for (const [sequence, type] of kinds.entries()) {
          if (!chance(2)) continue;
          await local.db.insert(events).values({ data: {}, messageId, sequence, type });
          facts.add(type);
        }
      } else if (chance(2)) facts.add("suppressed");
      if (chance(3)) {
        await local.db.insert(emailSuppressions).values({ email, orgId, reason: "unsubscribed" });
        facts.add("unsubscribed");
      } else if (chance(3)) {
        await local.db.insert(contacts).values({ email, orgId, unsubscribedAt: new Date(1_000) });
        facts.add("unsubscribed");
      } else if (chance(3)) {
        await local.db.insert(emailSuppressions).values({ email, orgId, reason: "bounced" });
      }
      await local.db.insert(broadcastRecipients).values({
        broadcastId,
        email,
        messageId,
        position: (position += 1),
        processedAt: new Date(1_000),
        status: messageId ? "queued" : facts.has("suppressed") ? "suppressed" : "failed",
      });
      truth.set(email, facts);
    }
  }
  const everybody = await list();
  expect(everybody).toHaveLength(states.length * 12);
  const shows = {
    bounced: (row: (typeof everybody)[number]) => row.bouncedAt !== null,
    clicked: (row: (typeof everybody)[number]) => row.clickedAt !== null,
    complained: (row: (typeof everybody)[number]) => row.complainedAt !== null,
    delivered: (row: (typeof everybody)[number]) => row.deliveredAt !== null,
    opened: (row: (typeof everybody)[number]) => row.openedAt !== null,
    sent: (row: (typeof everybody)[number]) => row.sentAt !== null,
    suppressed: (row: (typeof everybody)[number]) => row.status === "suppressed",
    unsubscribed: (row: (typeof everybody)[number]) => row.unsubscribed,
  };
  for (const [type, shown] of Object.entries(shows)) {
    const expected = [...truth].filter(([, facts]) => facts.has(type)).map(([email]) => email);
    expect(expected.length, type).toBeGreaterThan(2);
    expect((await list({ type })).map(({ email }) => email), `${type}, filtered`).toEqual(expected);
    expect(everybody.filter(shown).map(({ email }) => email), `${type}, shown`).toEqual(expected);
  }
});
