import { afterEach, beforeEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { GET, POST } from "../src/app/unsubscribe/one-click/route";
import { installTestDatabase, type LocalDatabase } from "../src/db/local";
import { contacts, emailSuppressions, messages } from "../src/db/schema";
import { createAudience, createContact, deleteAudience } from "../src/lib/audiences";
import { createBroadcast, processBroadcastJob } from "../src/lib/broadcasts";
import { createTemplate, publishTemplate } from "../src/lib/templates";
import { handleOneClickUnsubscribeRequest } from "../src/lib/unsubscribe-http";
import { createUnsubscribeUrl, oneClickUnsubscribeHeaders } from "../src/lib/unsubscribe-core";
import { seedMember, seedOrg } from "./helpers/d1-seed";

const previous = {
  PAPERBOY_PUBLIC_URL: process.env.PAPERBOY_PUBLIC_URL,
  PAPERBOY_UNSUBSCRIBE_SIGNING_KEY: process.env.PAPERBOY_UNSUBSCRIBE_SIGNING_KEY,
};
let local: LocalDatabase;
beforeEach(() => {
  local = installTestDatabase();
  process.env.PAPERBOY_PUBLIC_URL = "https://paperboy.example.com";
  process.env.PAPERBOY_UNSUBSCRIBE_SIGNING_KEY = Buffer.alloc(32, 7).toString("base64");
});
afterEach(() => {
  for (const [name, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  local.close();
});

/** Send a one-recipient broadcast and return its message's unsubscribe link. */
async function broadcastLink() {
  const orgId = await seedOrg(local.db);
  const actorUserId = await seedMember(local.db, [orgId], undefined, "owner");
  const audience = await createAudience({ actorUserId, orgId, payload: { name: "Readers" } });
  const contact = await createContact({
    actorUserId,
    audienceId: audience.id,
    orgId,
    payload: { email: "reader@example.net" },
  });
  const template = await createTemplate({
    actorUserId,
    orgId,
    payload: { name: "News", subject: "News", text: "News" },
  });
  await publishTemplate({ actorUserId, orgId, templateId: template.id });
  const broadcast = await createBroadcast({
    payload: {
      audience_id: audience.id,
      from: "news@example.org",
      name: "News",
      template_id: template.id,
    },
    principal: { actorUserId, apiKeyId: null, environment: "test", orgId, scopes: null },
  });
  await processBroadcastJob({ broadcastId: broadcast.id, orgId });
  const [message] = await local.db.select().from(messages);
  return {
    actorUserId,
    audienceId: audience.id,
    contactId: contact.id,
    headers: message.headers as Record<string, string>,
    orgId,
  };
}

function oneClick(link: string, body: BodyInit = new URLSearchParams({ "List-Unsubscribe": "One-Click" })) {
  return POST(new Request(link, { body, method: "POST" }));
}

test("broadcast mail carries a one-click link that opts the recipient out", async () => {
  const { contactId, headers, orgId } = await broadcastLink();
  expect(headers["List-Unsubscribe-Post"]).toBe("List-Unsubscribe=One-Click");
  const link = /^<(https:\/\/paperboy\.example\.com\/unsubscribe\/one-click\?token=[^>]+)>$/.exec(
    headers["List-Unsubscribe"],
  )?.[1];
  expect(link).toBeString();

  // Opening the link, as a scanner might, only leads to the confirmation page.
  const opened = GET(new Request(link!));
  expect(opened.status).toBe(303);
  expect(opened.headers.get("location")).toStartWith("/unsubscribe?token=");
  expect(await local.db.select().from(emailSuppressions)).toHaveLength(0);

  expect((await oneClick(link!)).status).toBe(200);
  const [suppression] = await local.db.select().from(emailSuppressions);
  expect(suppression).toMatchObject({ email: "reader@example.net", orgId, reason: "unsubscribed" });
  const [contact] = await local.db.select().from(contacts).where(eq(contacts.id, contactId));
  expect(contact.unsubscribedAt).toBeInstanceOf(Date);

  // Providers may repeat the request, and may send multipart instead.
  const form = new FormData();
  form.set("List-Unsubscribe", "One-Click");
  expect((await oneClick(link!, form)).status).toBe(200);
  expect(await local.db.select().from(emailSuppressions)).toHaveLength(1);
});

test("the link still opts the recipient out once their contact or audience is gone", async () => {
  const { actorUserId, audienceId, headers, orgId } = await broadcastLink();
  const link = headers["List-Unsubscribe"].slice(1, -1);
  await deleteAudience({ actorUserId, audienceId, orgId });
  expect(await local.db.select().from(contacts)).toHaveLength(0);

  expect((await oneClick(link)).status).toBe(200);
  expect((await oneClick(link)).status).toBe(200);
  expect(await local.db.select().from(emailSuppressions)).toMatchObject([
    { email: "reader@example.net", orgId, reason: "unsubscribed" },
  ]);

  // Importing the address again does not undo the opt-out.
  const audience = await createAudience({ actorUserId, orgId, payload: { name: "Readers" } });
  const contact = await createContact({
    actorUserId,
    audienceId: audience.id,
    orgId,
    payload: { email: "reader@example.net" },
  });
  expect(contact.unsubscribedAt).toBeInstanceOf(Date);
});

test("the link opts out the mailed address and the contact's newer one", async () => {
  const { contactId, headers, orgId } = await broadcastLink();
  await local.db
    .update(contacts)
    .set({ email: "new-address@example.net" })
    .where(eq(contacts.id, contactId));

  expect((await oneClick(headers["List-Unsubscribe"].slice(1, -1))).status).toBe(200);
  const suppressed = await local.db.select().from(emailSuppressions);
  expect(suppressed.map((row) => row.email).sort()).toEqual([
    "new-address@example.net",
    "reader@example.net",
  ]);
  expect(suppressed.every((row) => row.orgId === orgId)).toBe(true);
  const [contact] = await local.db.select().from(contacts);
  expect(contact.unsubscribedAt).toBeInstanceOf(Date);
});

test("requests without the one-click field or a valid token change nothing", async () => {
  const { headers } = await broadcastLink();
  const link = headers["List-Unsubscribe"].slice(1, -1);
  for (const body of ["", "List-Unsubscribe=Maybe", "x".repeat(5_000)]) {
    expect((await oneClick(link, new URLSearchParams(body))).status).toBe(400);
  }
  expect((await POST(new Request(link, { method: "POST" }))).status).toBe(400);
  expect((await oneClick(`${link}x`)).status).toBe(404);
  expect(await local.db.select().from(emailSuppressions)).toHaveLength(0);
});

test("a storage failure asks the provider to retry instead of losing the opt-out", async () => {
  const link = oneClickUnsubscribeHeaders(createUnsubscribeUrl({
      contactId: crypto.randomUUID(),
      email: "reader@example.net",
      orgId: crypto.randomUUID(),
    }))![
    "List-Unsubscribe"
  ].slice(1, -1);
  const response = await handleOneClickUnsubscribeRequest(
    new Request(link, {
      body: new URLSearchParams({ "List-Unsubscribe": "One-Click" }),
      method: "POST",
    }),
    {
      unsubscribe: async () => {
        throw new Error("D1_ERROR: Network connection lost.");
      },
    },
  );
  expect(response.status).toBe(503);
});

test("the headers need an HTTPS link with a token", () => {
  for (const url of [undefined, "", "not a url", "http://localhost:3000/unsubscribe?token=t", "https://x.example/unsubscribe"]) {
    expect(oneClickUnsubscribeHeaders(url)).toBeUndefined();
  }
});
