import "./support/d1-test-env";
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import type { LocalDatabase } from "../src/db/local";
import { events, messages, webhookDeliveries } from "../src/db/schema";
import { receiveInboundEmail } from "../src/lib/inbound";
import { insertMessageEvent } from "../src/lib/message-events";
import { deleteExpiredWebhookRecords } from "../src/lib/retention";
import { createWebhook } from "../src/lib/webhooks";
import { installD1TestDatabase } from "./d1-test-helpers";
import { seedMember, seedOrg } from "./helpers/d1-seed";

const now = new Date("2030-06-01T00:00:00Z");
const daysAgo = (days: number) => new Date(now.getTime() - days * 86_400_000);
let local: LocalDatabase;
let orgId: string;

beforeEach(async () => {
  local = installD1TestDatabase();
  orgId = await seedOrg(local.db);
  const actorUserId = await seedMember(local.db, [orgId], undefined, "owner");
  await createWebhook({
    actorUserId,
    encryptionKey: Buffer.alloc(32, 5),
    orgId,
    payload: { url: "https://hooks.example.com/paperboy" },
  });
});
afterEach(() => local.close());

const run = (value: string | undefined) =>
  deleteExpiredWebhookRecords({
    environment: { PAPERBOY_WEBHOOK_LOG_RETENTION_DAYS: value },
    now,
  });
const records = () => local.db.select().from(webhookDeliveries);

/** One event, its record in the given state since that many days ago. */
async function event(status: "delivered" | "failed" | "queued" | "sending", days: number) {
  const at = daysAgo(days);
  const [message] = await local.db
    .insert(messages)
    .values({ from: "a@example.org", orgId, subject: "Hi", textBody: "Hi", to: ["b@example.net"] })
    .returning();
  await insertMessageEvent({ createdAt: at, messageId: message!.id, type: "queued" });
  local.sqlite
    .query(
      `update webhook_deliveries set status = ?1, attempt_count = 1, last_attempt_at = ?2,
         delivered_at = iif(?1 = 'delivered', ?2, null),
         failed_at = iif(?1 = 'failed', ?2, null), failure_reason = iif(?1 = 'failed', 'Down', null),
         worker_id = iif(?1 = 'sending', 'w', null), lease_expires_at = iif(?1 = 'sending', ?2, null)
       where event_id = (select id from events where message_id = ?3)`,
    )
    .run(status, at.getTime(), message!.id);
}

test("webhook records are kept unless a valid retention is set", async () => {
  await event("delivered", 5_000);
  const logged = spyOn(console, "error").mockImplementation(() => undefined);
  try {
    for (const value of [undefined, "", "0", "-1", "30 days", "1.5"]) await run(value);
    expect(logged).toHaveBeenCalledTimes(4);
  } finally {
    logged.mockRestore();
  }
  expect(await records()).toHaveLength(1);
});

test("only old records of finished events go, and the events stay", async () => {
  await event("delivered", 31);
  await event("failed", 31);
  await event("queued", 31);
  await event("sending", 31);
  await event("delivered", 29);
  await event("failed", 29);

  await run("30");
  expect((await records()).map(({ status }) => status).sort()).toEqual([
    "delivered",
    "failed",
    "queued",
    "sending",
  ]);
  expect(await local.db.select().from(events)).toHaveLength(6);
});

test("mail that arrives again after its record has gone is not announced again", async () => {
  const mail = {
    payload: {
      from: "sender@example.org",
      message_id: "<once@example.org>",
      subject: "Hello",
      text: "Hello",
      to: ["reader@example.net"],
    },
    principal: { environment: "test" as const, orgId },
  };
  await receiveInboundEmail(mail);
  local.sqlite
    .query("update webhook_deliveries set status = 'delivered', delivered_at = 1, next_attempt_at = 1")
    .run();
  await run("30");
  expect(await records()).toEqual([]);

  expect(await receiveInboundEmail(mail)).toMatchObject({ replayed: true });
  expect(await records()).toEqual([]);
});

test("an event that was only tried long after it was due is kept as long as any other", async () => {
  await event("failed", 31);
  await event("delivered", 31);
  // Its webhook was off in between, and `next_attempt_at` stays as it was.
  local.sqlite
    .query(
      `update webhook_deliveries set failed_at = iif(status = 'failed', ?1, null),
         delivered_at = iif(status = 'delivered', ?1, null)`,
    )
    .run(daysAgo(1).getTime());
  await run("30");
  expect(await records()).toHaveLength(2);
});
