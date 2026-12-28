/** Emails of a broadcast that fail once it has passed them on, as in an outage of the provider. */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { eq, inArray } from "drizzle-orm";
import { createDatabase, setDatabase } from "../src/db";
import type { LocalDatabase } from "../src/db/local";
import { contacts, events, messages, orgMembers } from "../src/db/schema";
import { createAudience, deleteContact, importContacts } from "../src/lib/audiences";
import { AuthorizationError } from "../src/lib/authorization";
import { failedBroadcastEmails, resendFailedBroadcastEmails } from "../src/lib/broadcast-resend";
import { cancelBroadcast, createBroadcast, processBroadcastJob } from "../src/lib/broadcasts";
import { retryEmail } from "../src/lib/message-lifecycle";
import { postgresWorkerStore as store } from "../src/lib/postgres-worker-store";
import { createTemplate, publishTemplate } from "../src/lib/templates";
import { OutboundDeliveryError, processNextMessage } from "../src/lib/worker-core";
import { installD1TestDatabase } from "./d1-test-helpers";
import { seedMember, seedOrg } from "./helpers/d1-seed";
import { faultyBinding } from "./support/faulty-d1";

const environment = {
  PAPERBOY_PUBLIC_URL: "https://paperboy.example.com",
  PAPERBOY_UNSUBSCRIBE_SIGNING_KEY: Buffer.alloc(32, 7).toString("base64"),
};
const original = Object.keys(environment).map((name) => [name, process.env[name]] as const);
let local: LocalDatabase;
let actor: { actorUserId: string; orgId: string };
beforeEach(async () => {
  Object.assign(process.env, environment);
  local = installD1TestDatabase();
  const orgId = await seedOrg(local.db);
  actor = { actorUserId: await seedMember(local.db, [orgId], undefined, "owner"), orgId };
});
afterEach(() => {
  for (const [name, value] of original) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  local.close();
});

const everybody = ["ann", "bob", "cat", "dan", "eve", "fay"].map((name) => `${name}@example.net`);
async function broadcast(subject: string, people = everybody) {
  const audience = await createAudience({ ...actor, payload: { name: subject } });
  await importContacts({ ...actor, audienceId: audience.id, csv: `email\n${people.join("\n")}` });
  const { id: templateId } = await createTemplate({ ...actor, payload: { name: subject, subject, text: "News" } });
  await publishTemplate({ ...actor, templateId });
  const { id } = await createBroadcast({
    payload: { audience_id: audience.id, from: "news@shop.example.com", name: subject, template_id: templateId },
    principal: { ...actor, apiKeyId: null, environment: "test", scopes: null },
  });
  await processBroadcastJob({ broadcastId: id, orgId: actor.orgId });
  return id;
}
/** Send what is queued, to a provider that gives these addresses an error. */
async function deliver(errors: Record<string, string> = {}): Promise<string[]> {
  const sent: string[] = [];
  for (;;) {
    const { state } = await processNextMessage({
      adapter: {
        name: "test",
        send: async ({ subject, to: [to] }) => {
          if (errors[to]) throw new OutboundDeliveryError({ code: errors[to], reason: "No.", retryable: false });
          sent.push(`${subject}: ${to}`);
          return { providerMessageId: null };
        },
      },
      deliveryModes: ["test-sink"],
      store,
      workerId: "test",
    });
    if (state === "idle") return sent.toSorted();
  }
}
const outage = "cloudflare_email_unavailable";
const unverified = "cloudflare_e_sender_not_verified";

test("what an outage failed goes again to exactly those people, once", async () => {
  const id = await broadcast("News");
  const other = await broadcast("Other", ["ann@example.net"]);
  const [ann, bob, cat, dan, eve, fay] = everybody;
  // Nobody can say whether Dan has it, and Eve's address is refused.
  const errors = { [bob]: outage, [cat]: unverified, [dan]: "delivery_unconfirmed", [eve]: "cloudflare_e_recipient_not_allowed", [fay]: outage };
  expect(await deliver(errors)).toEqual([`News: ${ann}`, `Other: ${ann}`]);
  expect(await failedBroadcastEmails(actor)).toEqual(new Map([[id, { again: 3, failed: 5 }]]));
  expect(await failedBroadcastEmails({ orgId: crypto.randomUUID() })).toEqual(new Map());

  // Opted out in the console, which leaves no suppression.
  await local.db.update(contacts).set({ unsubscribedAt: new Date() }).where(eq(contacts.email, fay));
  const again = () => resendFailedBroadcastEmails({ ...actor, atOnce: 1, broadcastId: id });
  expect(await again()).toBe(3);
  expect(await again()).toBe(0);
  const queued = (await local.db.select().from(events)).filter(({ type }) => type === "queued");
  expect(queued).toHaveLength(7 + 3);
  expect(await deliver()).toEqual([`News: ${bob}`, `News: ${cat}`]);
  expect(await deliver()).toEqual([]);
  // Fay is no failure, and there is nothing left that a click could change.
  expect(await failedBroadcastEmails(actor)).toEqual(new Map([[id, { again: 0, failed: 2 }]]));
  expect(await resendFailedBroadcastEmails({ ...actor, broadcastId: other })).toBe(0);
});

test("only somebody who may send, for a broadcast of theirs that has ended by itself", async () => {
  const id = await broadcast("News");
  await deliver(Object.fromEntries(everybody.slice(1).map((email) => [email, outage])));
  const again = (input: object) => resendFailedBroadcastEmails({ ...actor, broadcastId: id, ...input });
  const member = await seedMember(local.db, [actor.orgId]);
  await local.db.update(orgMembers).set({ role: "member" }).where(eq(orgMembers.userId, member));
  await expect(again({ actorUserId: member })).rejects.toThrow(AuthorizationError);
  const orgId = await seedOrg(local.db);
  const stranger = await seedMember(local.db, [orgId], undefined, "owner");
  await expect(again({ actorUserId: stranger })).rejects.toThrow();
  await expect(again({ actorUserId: stranger, orgId })).rejects.toMatchObject({ code: "BROADCAST_NOT_FOUND" });

  await again({});
  await cancelBroadcast({ ...actor, broadcastId: id });
  await expect(again({})).rejects.toMatchObject({ code: "INVALID_TRANSITION" });
  expect(await deliver()).toEqual([]);
  expect((await local.db.select().from(messages)).filter(({ status }) => status === "sent")).toHaveLength(1);
});

test("nobody who was deleted gets it, as nothing says whether they had opted out", async () => {
  const id = await broadcast("News");
  const [ann, bob, , , , fay] = everybody;
  await deliver(Object.fromEntries(everybody.map((email) => [email, outage])));
  await local.db.update(contacts).set({ unsubscribedAt: new Date() }).where(eq(contacts.email, ann));
  const gone = await local.db.select().from(contacts).where(inArray(contacts.email, [ann, bob]));
  for (const { audienceId, id: contactId } of gone) {
    await deleteContact({ ...actor, audienceId: audienceId!, contactId });
  }
  expect(await failedBroadcastEmails(actor)).toEqual(new Map([[id, { again: 4, failed: 6 }]]));
  const all = await local.db.select().from(messages);
  const one = (email: string) => retryEmail({ messageId: all.find(({ to }) => to[0] === email)!.id, principal: actor });
  await expect(one(ann)).rejects.toMatchObject({ code: "RECIPIENT_SUPPRESSED" });
  expect(await one(fay)).toMatchObject({ status: "queued" });
  expect(await resendFailedBroadcastEmails({ ...actor, broadcastId: id })).toBe(3);
  expect(await deliver()).toEqual(everybody.slice(2).map((email) => `News: ${email}`));
});

test("a long list becomes due no faster than the cron passes it on", async () => {
  const id = await broadcast("News");
  await deliver(Object.fromEntries(everybody.map((email) => [email, outage])));
  const started = Date.now();
  await resendFailedBroadcastEmails({ ...actor, atOnce: 1, broadcastId: id, perMinute: 2 });
  const due = (await local.db.select().from(messages)).map(({ nextAttemptAt }) => nextAttemptAt.getTime() - started);
  expect(due.map((wait) => Math.floor(wait / 60_000)).toSorted()).toEqual([0, 0, 1, 1, 2, 2]);
});

test("whichever database call fails while sending again, a second click reaches everybody once", async () => {
  let clicks = 0;
  for (const when of ["before", "after"] as const) {
    for (let call = 1; ; call += 1) {
      const id = await broadcast(`${when} ${call}`, everybody.slice(0, 3));
      expect(await deliver(Object.fromEntries(everybody.map((email) => [email, outage])))).toEqual([]);
      const { d1, state } = faultyBinding(local.sqlite, [{ call, when }]);
      setDatabase(createDatabase(d1 as never));
      state.armed = true;
      const click = () => resendFailedBroadcastEmails({ ...actor, atOnce: 1, broadcastId: id });
      const first = await click().then(() => true, () => false);
      const reached = state.calls >= call;
      setDatabase(local.db);
      expect(first, `D1 call ${call} failed ${when} it ran`).toBe(!reached);
      await click();
      expect(await deliver()).toEqual(everybody.slice(0, 3).map((email) => `${when} ${call}: ${email}`));
      clicks += 1;
      if (!reached) break;
    }
  }
  expect(clicks).toBeGreaterThan(10);
});
