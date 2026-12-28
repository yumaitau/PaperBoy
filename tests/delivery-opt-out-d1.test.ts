import { afterEach, beforeEach, expect, test } from "bun:test";
import { eq, ne } from "drizzle-orm";
import type { LocalDatabase } from "../src/db/local";
import {
  audiences,
  broadcastRecipients,
  broadcasts,
  contacts,
  emailSuppressions,
  events,
  messages,
} from "../src/db/schema";
import { queueEmail } from "../src/lib/messages";
import { postgresWorkerStore as store } from "../src/lib/postgres-worker-store";
import { processNextMessage } from "../src/lib/worker-core";
import { installD1TestDatabase } from "./d1-test-helpers";
import { seedOrg, seedVerifiedDomain } from "./helpers/d1-seed";

let local: LocalDatabase;
let orgId: string;
beforeEach(async () => {
  local = installD1TestDatabase();
  orgId = await seedOrg(local.db);
  await seedVerifiedDomain(local.db, orgId, "shop.example.com");
});
afterEach(() => local.close());

const queued = async (recipients: { bcc?: string; cc?: string; to: string }) =>
  (
    await queueEmail({
      payload: { from: "a@shop.example.com", subject: "Hello", text: "Hello", ...recipients },
      principal: { actorUserId: null, apiKeyId: null, environment: "test", orgId, scopes: null },
    })
  ).id;

/** Deliver it, and say how that ended. */
async function deliver(messageId: string) {
  let sent = 0;
  await processNextMessage({
    adapter: {
      name: "test",
      send: async () => {
        sent += 1;
        return { providerMessageId: null };
      },
    },
    deliveryModes: ["test-sink"],
    messageId,
    store,
    workerId: "test",
  });
  const [row] = await local.db.select().from(messages).where(eq(messages.id, messageId));
  return { code: row.lastErrorCode, reason: row.failureReason, sent, status: row.status };
}

test("an email waiting to go out is stopped when its recipient is suppressed", async () => {
  const reasons = {
    bounced: "Recipient is suppressed after a permanent bounce.",
    complained: "Recipient is suppressed after a complaint.",
    manual: "Recipient is on the organization suppression list.",
    unsubscribed: "Recipient unsubscribed from organization mail.",
  } as const;
  for (const [index, reason] of (["manual", "unsubscribed", "bounced", "complained"] as const).entries()) {
    const email = `reader${index}@example.net`;
    const waiting = [
      await queued({ to: `Reader <READER${index}@Example.net>` }),
      await queued({ cc: email, to: "somebody@example.net" }),
      await queued({ bcc: email, to: "somebody@example.net" }),
    ];
    await local.db.insert(emailSuppressions).values({ email, orgId, reason });
    for (const id of waiting) {
      expect(await deliver(id)).toEqual({
        code: "recipient_suppressed",
        reason: reasons[reason],
        sent: 0,
        status: "failed",
      });
    }
  }
});

test("suppressions of another organisation stop nothing", async () => {
  const id = await queued({ to: "reader@example.net" });
  await local.db
    .insert(emailSuppressions)
    .values({ email: "reader@example.net", orgId: await seedOrg(local.db), reason: "complained" });
  expect(await deliver(id)).toMatchObject({ sent: 1, status: "sent" });
});

test("a contact marked as unsubscribed misses its broadcasts, and nothing else", async () => {
  const [mine, other] = await local.db
    .insert(audiences)
    .values([{ name: "News", orgId }, { name: "Offers", orgId }])
    .returning();
  const [listed] = await local.db
    .insert(contacts)
    .values({ audienceId: mine.id, email: "reader@example.net", orgId })
    .returning();
  const marked = { email: "reader@example.net", orgId, unsubscribedAt: new Date() };
  // What each kind of contact with that address stops, if it is marked.
  const cases = [
    { contact: { ...marked, audienceId: other.id }, newsletter: "sent" },
    { contact: { ...marked, audienceId: null }, newsletter: "failed" },
    { contact: null, newsletter: "failed" },
  ] as const;
  for (const { contact, newsletter: expected } of cases) {
    await local.db.delete(contacts).where(ne(contacts.id, listed.id));
    if (contact) await local.db.insert(contacts).values(contact);
    else await local.db.update(contacts).set({ unsubscribedAt: new Date() }).where(eq(contacts.id, listed.id));
    const [receipt, newsletter] = [
      await queued({ to: "reader@example.net" }),
      await queued({ to: "reader@example.net" }),
    ];
    const [broadcast] = await local.db
      .insert(broadcasts)
      .values({
        environment: "test",
        from: "a@shop.example.com",
        name: "News",
        orgId,
        templateName: "News",
        templateSubject: "Hello",
        templateText: "Hello",
      })
      .returning();
    await local.db.insert(broadcastRecipients).values({
      broadcastId: broadcast.id,
      contactId: listed.id,
      email: "reader@example.net",
      messageId: newsletter,
      position: 0,
      status: "queued",
    });
    expect(await deliver(receipt)).toMatchObject({ sent: 1, status: "sent" });
    expect(await deliver(newsletter), JSON.stringify(contact)).toMatchObject({
      sent: expected === "sent" ? 1 : 0,
      status: expected,
    });
  }
});

test("an email of a broadcast that is cancelled is cancelled too, and says so once", async () => {
  const id = await queued({ to: "reader@example.net" });
  const [broadcast] = await local.db
    .insert(broadcasts)
    .values({
      environment: "test",
      from: "a@shop.example.com",
      name: "News",
      orgId,
      status: "paused",
      templateName: "News",
      templateSubject: "Hello",
      templateText: "Hello",
    })
    .returning();
  await local.db.insert(broadcastRecipients).values({
    broadcastId: broadcast.id,
    email: "reader@example.net",
    messageId: id,
    position: 0,
    status: "queued",
  });
  await local.db.update(broadcasts).set({ status: "cancelled" });
  expect(await deliver(id)).toEqual({ code: null, reason: null, sent: 0, status: "cancelled" });
  expect(await deliver(id)).toMatchObject({ sent: 0, status: "cancelled" });
  const recorded = await local.db.select({ type: events.type }).from(events).where(eq(events.messageId, id));
  expect(recorded.map(({ type }) => type).toSorted()).toEqual(["cancelled", "queued"]);
});
