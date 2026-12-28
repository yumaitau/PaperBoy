/** A broadcast that was planned months ahead, and lists that have changed since. */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { and, eq, isNull, sql } from "drizzle-orm";
import { createDatabase, setDatabase } from "../src/db";
import type { LocalDatabase } from "../src/db/local";
import { broadcastRecipients, broadcasts, contacts, emailSuppressions, messages } from "../src/db/schema";
import { createAudience, deleteContact, importContacts, updateContact } from "../src/lib/audiences";
import { resendFailedBroadcastEmails } from "../src/lib/broadcast-resend";
import { createBroadcast, processBroadcastJob } from "../src/lib/broadcasts";
import { retryEmail } from "../src/lib/message-lifecycle";
import { postgresWorkerStore } from "../src/lib/postgres-worker-store";
import { updateTopLevelContact } from "../src/lib/segments";
import { createTemplate, publishTemplate } from "../src/lib/templates";
import { unsubscribe } from "../src/lib/unsubscribe";
import { createUnsubscribeToken } from "../src/lib/unsubscribe-core";
import { processNextMessage } from "../src/lib/worker-core";
import { installD1TestDatabase } from "./d1-test-helpers";
import { seedMember, seedOrg } from "./helpers/d1-seed";
import { runOverlapping, watchedBinding } from "./support/overlap";

const unsubscribeUrl = () => "https://paperboy.test/unsubscribe";
const [ann, bob, cat] = ["ann@example.net", "bob@example.net", "cat@example.net"];
const csv = `email\n${[ann, bob, cat].join("\n")}`;
let local: LocalDatabase;
let actor: { actorUserId: string; orgId: string };
let audienceId: string;
let broadcastId: string;

beforeEach(async () => {
  local = installD1TestDatabase();
  const orgId = await seedOrg(local.db);
  actor = { actorUserId: await seedMember(local.db, [orgId], undefined, "owner"), orgId };
  audienceId = (await createAudience({ ...actor, payload: { name: "News" } })).id;
  await importContacts({ ...actor, audienceId, csv });
  const { id: templateId } = await createTemplate({ ...actor, payload: { name: "News", subject: "News", text: "News" } });
  await publishTemplate({ ...actor, templateId });
  const payload = {
    audience_id: audienceId,
    from: "news@shop.example.com",
    name: "News",
    scheduled_for: new Date(Date.now() + 30 * 24 * 60 * 60_000).toISOString(),
    template_id: templateId,
  };
  const principal = { ...actor, apiKeyId: null, environment: "test", scopes: null } as const;
  broadcastId = (await createBroadcast({ payload, principal }, { unsubscribeUrl })).id;
});
afterEach(() => local.close());

const idOf = async (email: string, list: string | null = audienceId) => {
  const where = and(eq(contacts.email, email), list ? eq(contacts.audienceId, list) : isNull(contacts.audienceId));
  return (await local.db.select().from(contacts).where(where))[0].id;
};
const mark = async (email: string, list?: string) =>
  updateTopLevelContact({ ...actor, contactId: await idOf(email, list), payload: { unsubscribed: true } });
async function importAgain() {
  for (const email of [ann, bob, cat]) {
    await deleteContact({ ...actor, audienceId, contactId: await idOf(email) });
  }
  await importContacts({ ...actor, audienceId, csv });
}
/** The day comes, and the queue passes it on. */
async function passOn() {
  await local.db.update(broadcasts).set({ scheduledFor: new Date(1) });
  await processBroadcastJob({ broadcastId, orgId: actor.orgId }, { unsubscribeUrl });
}
async function deliver() {
  const sent: string[] = [];
  for (;;) {
    const { state } = await processNextMessage({
      adapter: { name: "test", send: async ({ to }) => (sent.push(to[0]), { providerMessageId: null }) },
      deliveryModes: ["test-sink"],
      store: postgresWorkerStore,
      workerId: "test",
    });
    if (state === "idle") return sent.toSorted();
  }
}

test("somebody marked as opted out after their list was imported again does not get it", async () => {
  await importAgain();
  await mark(ann);
  await passOn();
  expect(await deliver()).toEqual([bob, cat]);
});

test("nor if they are marked while their email waits for the provider", async () => {
  await importAgain();
  await passOn();
  await mark(ann);
  expect(await deliver()).toEqual([bob, cat]);
});

test("nor if they are deleted after that, before the day or while it waits", async () => {
  await importAgain();
  const leave = async (email: string) => {
    await mark(email);
    await deleteContact({ ...actor, audienceId, contactId: await idOf(email) });
  };
  await leave(ann);
  await passOn();
  await leave(bob);
  expect(await deliver()).toEqual([cat]);
});

test("another list, or another address, says nothing about this one", async () => {
  const other = await createAudience({ ...actor, payload: { name: "Offers" } });
  await importContacts({ ...actor, audienceId: other.id, csv });
  await mark(ann, other.id);
  await importAgain();
  await updateContact({ ...actor, audienceId, contactId: await idOf(bob), payload: { email: "bobby@example.net" } });
  await passOn();
  expect(await deliver()).toEqual([ann, bob, cat]);
});

test("the broadcast goes on with the next person when somebody is deleted while their email is made", async () => {
  const [{ id }] = await local.db.update(broadcasts).set({ scheduledFor: new Date(1) }).returning();
  setDatabase(createDatabase(watchedBinding(local.sqlite) as never));
  const work = () => processBroadcastJob({ broadcastId: id, orgId: actor.orgId }, { unsubscribeUrl });
  const leave = async () => {
    await mark(ann);
    await deleteContact({ ...actor, audienceId, contactId: await idOf(ann) });
  };
  for (let at = 1; ; at += 1) {
    await local.db.delete(messages);
    await local.db.delete(contacts);
    await importContacts({ ...actor, audienceId, csv });
    await local.db.update(broadcasts).set({ completedAt: null, scheduledFor: new Date(1), status: "scheduled" });
    for (const email of [ann, bob, cat]) {
      const fresh = { contactId: await idOf(email), messageId: null, processedAt: null, status: "pending" } as const;
      await local.db.update(broadcastRecipients).set(fresh).where(eq(broadcastRecipients.email, email));
    }
    const { first, second } = await runOverlapping(work, leave, at);
    if (second === undefined) break;
    expect({ at, first }).toEqual({ at, first: null });
    expect((await local.db.select().from(broadcasts))[0].status).toBe("completed");
  }
  setDatabase(local.db);
});

/** Runs `leave` just before call number `at` of `work`, and says whether it had that many. */
async function during(work: () => Promise<unknown>, leave: () => Promise<unknown>, at: number) {
  setDatabase(createDatabase(watchedBinding(local.sqlite) as never));
  try {
    return (await runOverlapping(work, leave, at)).second !== undefined;
  } finally {
    setDatabase(local.db);
  }
}

test("whoever opts out at any moment before their email is handed over does not get it", async () => {
  const key = Buffer.alloc(32, 7);
  const other = await createAudience({ ...actor, payload: { name: "Offers" } });
  await importContacts({ ...actor, audienceId: other.id, csv });
  const { id: templateId } = await createTemplate({ ...actor, payload: { name: "Offers", subject: "Offers", text: "Offers" } });
  await publishTemplate({ ...actor, templateId });
  const outage = { failedAt: new Date(), failureReason: "Down", lastErrorCode: "cloudflare_email_unavailable", status: "failed" } as const;
  let current = "";
  const plan = async () => {
    const payload = { audience_id: other.id, from: "news@shop.example.com", name: "Offers", template_id: templateId };
    const principal = { ...actor, apiKeyId: null, environment: "test", scopes: null } as const;
    current = (await createBroadcast({ payload, principal }, { unsubscribeUrl })).id;
  };
  const pass = () => processBroadcastJob({ broadcastId: current, orgId: actor.orgId }, { unsubscribeUrl });
  const fail = async () => {
    await plan();
    await pass();
    await local.db.update(messages).set(outage).where(eq(messages.status, "queued"));
  };
  const annsEmail = async () =>
    (await local.db.select().from(messages).where(eq(messages.status, "failed"))).find(({ to }) => to[0] === ann)!.id;
  const works: Record<string, { before: () => Promise<unknown>; work: () => Promise<unknown> }> = {
    planning: { before: async () => {}, work: plan },
    preparing: { before: plan, work: pass },
    "sending all again": { before: fail, work: () => resendFailedBroadcastEmails({ ...actor, broadcastId: current }) },
    "sending one again": { before: fail, work: async () => retryEmail({ messageId: await annsEmail(), principal: actor }) },
  };
  // By the link in a mail for the other list, or marked on this one.
  const ways: Record<string, () => Promise<unknown>> = {
    link: async () => {
      const token = createUnsubscribeToken({ contactId: await idOf(ann), email: ann, key, orgId: actor.orgId });
      await unsubscribe({ key, token });
    },
    mark: () => mark(ann, other.id),
    "mark and deletion": async () => {
      await mark(ann, other.id);
      await deleteContact({ ...actor, audienceId: other.id, contactId: await idOf(ann, other.id) });
    },
  };
  let moments = 0;
  for (const [name, { before, work }] of Object.entries(works)) {
    for (const [way, leave] of Object.entries(ways)) {
      for (let at = 1; ; at += 1) {
        await local.db.delete(messages);
        await local.db.delete(emailSuppressions);
        await local.db.update(contacts).set({ unsubscribedAt: null });
        await importContacts({ ...actor, audienceId: other.id, csv });
        await before();
        const left = await during(work, leave, at);
        if (!left) break;
        moments += 1;
        await pass().catch(() => {});
        expect(await deliver(), `${way} at call ${at} of ${name}`).not.toContain(ann);
      }
    }
  }
  expect(moments).toBeGreaterThan(40);
}, 90_000);

test("nor whoever is deleted between their email being picked up and the check for opt-outs", async () => {
  await passOn();
  await local.db.delete(messages).where(sql`json_extract(${messages.to}, '$[0]') <> ${ann}`);
  const [email] = await local.db.select().from(messages);
  const mailed: boolean[] = [];
  for (let at = 1; ; at += 1) {
    await local.db.delete(contacts);
    await importContacts({ ...actor, audienceId, csv });
    await local.db.update(broadcastRecipients).set({ contactId: await idOf(ann) }).where(eq(broadcastRecipients.email, ann));
    const fresh = { attemptCount: 0, cancelledAt: null, lastErrorCode: null, sentAt: null, status: "queued" } as const;
    await local.db.update(messages).set(fresh).where(eq(messages.id, email.id));
    let sent: string[] = [];
    const left = await during(
      async () => (sent = await deliver()),
      async () => {
        await mark(ann);
        await deleteContact({ ...actor, audienceId, contactId: await idOf(ann) });
      },
      at,
    );
    if (!left) break;
    mailed.push(sent.includes(ann));
  }
  // Before it is picked up, before the check, and from then on it is on its way.
  expect(mailed.slice(0, 3)).toEqual([false, false, true]);
});
