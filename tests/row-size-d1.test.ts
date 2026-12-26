import "./support/d1-test-env";
import { afterAll, beforeAll, beforeEach, afterEach, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { eq } from "drizzle-orm";
import type { LocalDatabase } from "../src/db/local";
import { broadcastRecipients, messages, orgs, receivedEmails, webhookDeliveries } from "../src/db/schema";
import { createAudience, createContact } from "../src/lib/audiences";
import { createBroadcast, getBroadcast, processBroadcastJob, updateScheduledBroadcast } from "../src/lib/broadcasts";
import { receiveInboundEmail } from "../src/lib/inbound";
import { setJobQueueProducer } from "../src/lib/job-queue";
import { queueEmail } from "../src/lib/messages";
import { contentBytes, fitBytes, MAX_ROW_CONTENT_BYTES } from "../src/lib/row-size";
import { createTemplate, publishTemplate } from "../src/lib/templates";
import { createWebhook } from "../src/lib/webhooks";
import { installD1TestDatabase, seedOrgUsers } from "./d1-test-helpers";

/**
 * D1 refuses a row over 2,000,000 bytes, but nothing on this side of a
 * deployment does, except the local database these tests run on.
 */
const settings = {
  PAPERBOY_CLOUDFLARE_EMAIL_SENDER_DOMAINS: "sender.example.com",
  PAPERBOY_PUBLIC_URL: "https://paperboy.example",
  PAPERBOY_UNSUBSCRIBE_SIGNING_KEY: randomBytes(32).toString("base64"),
};
const previous = Object.fromEntries(Object.keys(settings).map((name) => [name, process.env[name]]));
beforeAll(() => {
  Object.assign(process.env, settings);
  setJobQueueProducer({ send: async () => undefined });
  (globalThis as { __PAPERBOY_ENV__?: unknown }).__PAPERBOY_ENV__ = {
    EMAIL: { send: async () => ({ messageId: "<sent@example.com>" }) },
  };
});
afterAll(() => {
  setJobQueueProducer(null);
  delete (globalThis as { __PAPERBOY_ENV__?: unknown }).__PAPERBOY_ENV__;
  for (const [name, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

let local: LocalDatabase;
let actor: { actorUserId: string; orgId: string };
beforeEach(async () => {
  local = installD1TestDatabase();
  actor = { actorUserId: crypto.randomUUID(), orgId: crypto.randomUUID() };
  await seedOrgUsers(local, {
    members: [{ orgId: actor.orgId, role: "admin", userId: actor.actorUserId }],
    orgs: [actor.orgId],
  });
  await local.db.update(orgs).set({ outboundProvider: "cloudflare-email" });
});
afterEach(() => local.close());

const kb = (count: number, character = "x") => character.repeat(count * 1_000);
const tooLarge = (field: string) => ({
  issues: [{ field, message: expect.stringContaining("must not exceed 1.95 MB together") }],
});

test("bytes are counted and cut as they are stored", () => {
  expect(contentBytes("é", null, undefined, ["a"], { b: "€" })).toBe(2 + 5 + 11);
  expect(fitBytes("aé€👩", 100)).toBe("aé€👩");
  // Never half a character: a is 1 byte, é 2, € 3, and 👩 4.
  expect([0, 1, 2, 3, 5, 6, 9, 10].map((bytes) => fitBytes("aé€👩", bytes))).toEqual([
    "", "a", "a", "aé", "aé", "aé€", "aé€", "aé€👩",
  ]);
});

test("an email that D1 could not store is refused with a reason", async () => {
  const send = (content: object) =>
    queueEmail({
      payload: { from: "a@sender.example.com", subject: "Hi", to: "b@example.net", ...content },
      principal: { ...actor, apiKeyId: null, environment: "live", scopes: null },
    } as Parameters<typeof queueEmail>[0]);
  await expect(send({ html: kb(1_000), text: kb(1_000) })).rejects.toMatchObject(tooLarge("html"));
  // Within the limit in characters, but not in bytes.
  await expect(send({ text: kb(1_000, "ж") })).rejects.toMatchObject(tooLarge("text"));
  expect(await local.db.select().from(messages)).toEqual([]);

  await send({ html: kb(950), text: kb(950) });
  expect(await local.db.select().from(messages)).toHaveLength(1);
});

test("a template or broadcast that D1 could not store is refused with a reason", async () => {
  const template = (content: object) =>
    createTemplate({ ...actor, payload: { name: "News", subject: "Hi", ...content } });
  await expect(template({ html: kb(1_000), text: kb(1_000) })).rejects.toMatchObject(tooLarge("body"));

  const { id: templateId } = await template({ text: kb(900) });
  await publishTemplate({ ...actor, templateId });
  const audience = await createAudience({ ...actor, payload: { name: "Readers" } });
  await createContact({ ...actor, audienceId: audience.id, payload: { email: "r@example.net" } });
  const { id: broadcastId } = await createBroadcast({
    payload: {
      audience_id: audience.id,
      from: "a@sender.example.com",
      name: "Edition",
      scheduled_for: "2090-01-01T00:00:00Z",
      template_id: templateId,
    },
    principal: { ...actor, apiKeyId: null, environment: "live", scopes: null },
  });
  await expect(
    updateScheduledBroadcast({ ...actor, broadcastId, payload: { html: kb(1_200) } }),
  ).rejects.toMatchObject(tooLarge("html"));
});

test("a recipient whose own copy is too large does not hold up the others", async () => {
  const audience = await createAudience({ ...actor, payload: { name: "Readers" } });
  for (const [email, name] of [["ada@example.net", "Ada"], ["long@example.net", "x".repeat(200)]] as const) {
    await createContact({ ...actor, audienceId: audience.id, payload: { email, name } });
  }
  const { id: templateId } = await createTemplate({
    ...actor,
    payload: { name: "News", subject: "Hi", text: "{{name}} ".repeat(12_000) },
  });
  await publishTemplate({ ...actor, templateId });
  const principal = { ...actor, apiKeyId: null, environment: "live" as const, scopes: null };
  const { id: broadcastId } = await createBroadcast({
    payload: { audience_id: audience.id, from: "a@sender.example.com", name: "E", template_id: templateId },
    principal,
  });
  await processBroadcastJob({ broadcastId, orgId: actor.orgId });
  expect(await getBroadcast({ ...actor, broadcastId })).toMatchObject({ status: "completed" });
  const recipients = await local.db.select().from(broadcastRecipients).orderBy(broadcastRecipients.email);
  expect(recipients.map(({ status }) => status)).toEqual(["queued", "failed"]);
});

test("received mail is cut to fit rather than refused", async () => {
  const receive = async (raw: Buffer) => {
    await receiveInboundEmail({
      payload: { email: raw },
      principal: { environment: "test", orgId: actor.orgId },
    });
    const [row] = await local.db.select().from(receivedEmails);
    await local.db.delete(receivedEmails).where(eq(receivedEmails.id, row!.id));
    return row!;
  };
  const head = "From: a@example.net\r\nTo: b@example.org\r\nSubject: s\r\n";

  // Cyrillic doubles in size on its way into the database.
  const cyrillic = await receive(
    Buffer.concat([
      Buffer.from(`${head}Content-Type: text/plain; charset=windows-1251\r\n\r\n`),
      Buffer.alloc(1_900_000, 0xe0),
    ]),
  );
  expect(cyrillic.textBody).toMatch(/^а+$/);
  expect(contentBytes(cyrillic.textBody)).toBeGreaterThan(1_940_000);
  expect(contentBytes(cyrillic.textBody)).toBeLessThanOrEqual(MAX_ROW_CONTENT_BYTES);

  // A short text stays whole beside HTML with a picture in it.
  const parts = `--x\r\n\r\nHello\r\n--x\r\nContent-Type: text/html\r\n\r\n<p>${kb(2_000)}\r\n--x--`;
  const both = await receive(
    Buffer.from(`${head}Content-Type: multipart/alternative; boundary=x\r\n\r\n${parts}`),
  );
  expect(both.textBody).toBe("Hello");
  expect(both.html!.length).toBeGreaterThan(1_940_000);
});

test("hundreds of long recipients do not keep received mail from being stored", async () => {
  await createWebhook({
    ...actor,
    encryptionKey: Buffer.alloc(32, 3),
    payload: { url: "https://hooks.example.com/in" },
  });
  const to = Array.from({ length: 500 }, (_, index) => `${index}${"x".repeat(200)}@example.org`);
  await receiveInboundEmail({
    envelopeRecipients: ["help@example.org"],
    payload: { email: `From: a@example.net\r\nTo: ${to.join(",\r\n ")}\r\n\r\nHi` },
    principal: { environment: "test", orgId: actor.orgId },
  });
  expect((await local.db.select().from(receivedEmails))[0]!.to).toHaveLength(500);
  const [delivery] = await local.db.select().from(webhookDeliveries);
  expect(JSON.parse(delivery!.body).data.to.length).toBeGreaterThan(200);
});
