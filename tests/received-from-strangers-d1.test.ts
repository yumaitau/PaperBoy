/** What people outside can do to PaperBoy with the mail they send in. */
import { afterEach, beforeEach, expect, test } from "bun:test";
import type { SQL } from "drizzle-orm";
import { setDatabase, type Database } from "../src/db";
import type { LocalDatabase } from "../src/db/local";
import { receivedEmailAttachments, receivedEmails, webhookDeliveries, webhookEndpoints } from "../src/db/schema";
import { type AttachmentStore, attachmentStore } from "../src/lib/attachment-storage";
import { withoutInvitationLinks } from "../src/lib/organization-invite-content";
import { deleteExpiredReceivedEmails } from "../src/lib/retention";
import {
  inboundEmailApiBody,
  inboundEmailSummaryApiBody,
  parseInboundEmailInput,
} from "../src/lib/inbound-core";
import { handleInboundEmail } from "../worker/inbound-email";
import { installD1TestDatabase } from "./d1-test-helpers";
import { seedOrg, seedVerifiedDomain } from "./helpers/d1-seed";

const DAY = 24 * 60 * 60 * 1_000;
const originalStore = { ...attachmentStore };
const originalUrl = process.env.PAPERBOY_PUBLIC_URL;
const log = console.log;
let local: LocalDatabase;
let orgId: string;
let files: Map<string, Buffer>;
beforeEach(async () => {
  console.log = () => {};
  process.env.PAPERBOY_PUBLIC_URL = "https://paperboy.example";
  local = installD1TestDatabase();
  files = new Map();
  Object.assign(attachmentStore, {
    delete: async (key) => void files.delete(key),
    put: async ({ content, storageKey }) => void files.set(storageKey, content),
    read: async (key) => files.get(key)!,
  } satisfies AttachmentStore);
  orgId = await seedOrg(local.db);
  await seedVerifiedDomain(local.db, orgId, "shop.example.com");
});
afterEach(() => {
  console.log = log;
  Object.assign(attachmentStore, originalStore);
  if (originalUrl === undefined) delete process.env.PAPERBOY_PUBLIC_URL;
  else process.env.PAPERBOY_PUBLIC_URL = originalUrl;
  local.close();
});

/** Hand an email to the Worker, and say how the sender's server was answered. */
async function send(headers: Record<string, string>, body: string): Promise<string> {
  const lines = Object.entries({ From: "a@b.example", To: "orders@shop.example.com", Subject: "Hello", ...headers });
  const bytes = new TextEncoder().encode(`${lines.map(([name, value]) => `${name}: ${value}`).join("\r\n")}\r\n\r\n${body}`);
  let answer = "accepted";
  await handleInboundEmail({
    raw: new Response(bytes).body as ReadableStream<Uint8Array>,
    rawSize: bytes.byteLength,
    setReject: (reason) => void (answer = reason),
    to: "orders@shop.example.com",
  }).catch(() => (answer = "try again later"));
  return answer;
}
const stored = () => local.db.select().from(receivedEmails).orderBy(receivedEmails.createdAt);

test("another email with a Message-ID that was used before is kept", async () => {
  const id = { "Message-ID": "<order-1043@shop.example>" };
  expect(await send({ ...id, From: "anyone@attacker.example" }, "x")).toBe("accepted");
  const real = { ...id, From: "customer@shop.example", Subject: "Order 1043" };
  expect(await send(real, "Please cancel it")).toBe("accepted");
  // Sent again by a server that missed the answer, by the same route and by another.
  expect(await send(real, "Please cancel it")).toBe("accepted");
  expect(await send({ Received: "by relay-2.example", ...id, From: "anyone@attacker.example" }, "x")).toBe("accepted");
  expect((await stored()).map(({ from, rfc822MessageId, subject }) => [from, subject, rfc822MessageId])).toEqual([
    ["anyone@attacker.example", "Hello", "order-1043@shop.example"],
    ["customer@shop.example", "Order 1043", null],
  ]);
});

test("an invitation that arrives here lets no reader in", async () => {
  const link = `https://paperboy.example/invite/${crypto.randomUUID()}`;
  const other = `https://elsewhere.example/invite/${crypto.randomUUID()}`;
  await send(
    { "Content-Type": "text/html" },
    `<p><a href="${link}">Join</a> or ${link.toUpperCase().replace("INVITE", "invite")} or ${other}</p>`,
  );
  const [email] = await stored();
  const shown = `${email.html} ${email.textBody}`;
  expect(shown).toContain("https://paperboy.example/invite/hidden-by-paperboy");
  expect(shown.toLowerCase()).not.toContain(link.split("/").at(-1)!);
  expect(shown).toContain(other);
  expect(withoutInvitationLinks(null)).toBeNull();
  expect(withoutInvitationLinks(link, undefined)).not.toContain(link);
});

test("received mail can be deleted after a while, with everything that belongs to it", async () => {
  const [endpoint] = await local.db
    .insert(webhookEndpoints)
    .values({ encryptedSecret: "s".repeat(32), orgId, url: "https://hooks.example.com/in" })
    .returning();
  const attachment = {
    "Content-Disposition": 'attachment; filename="a.txt"',
    "Content-Type": 'text/plain; name="a.txt"',
  };
  for (let number = 0; number < 60; number += 1) await send({ ...attachment, Subject: `Old ${number}` }, `${number}`);
  local.sqlite.exec(`update received_emails set created_at = created_at - ${40 * DAY}`);
  await send({ ...attachment, Subject: "New" }, "new");
  expect(files.size).toBe(61);
  expect(await local.db.select().from(webhookDeliveries)).toHaveLength(61);

  const run = (days?: string) =>
    deleteExpiredReceivedEmails({ environment: { PAPERBOY_RECEIVED_EMAIL_RETENTION_DAYS: days } });
  expect(await run()).toBe(0);
  expect(await run("50")).toBe(0);
  expect([await run("30"), await run("30"), await run("30")]).toEqual([50, 10, 0]);
  expect((await stored()).map(({ subject }) => subject)).toEqual(["New"]);
  const [kept] = await local.db.select().from(receivedEmailAttachments);
  expect([...files.keys()]).toEqual([kept.storageKey]);
  const left = await local.db.select().from(webhookDeliveries);
  expect(left.map(({ endpointId }) => endpointId)).toEqual([endpoint.id]);
});

test("mail from outside does not take the last room in the database", async () => {
  const full = (bytes: number) =>
    setDatabase(
      new Proxy(local.db, {
        get(target, property, receiver) {
          const value = Reflect.get(target, property, receiver);
          if (typeof value !== "function") return value;
          if (property !== "run") return value.bind(target);
          // D1 reports its size with every answer, but only one query asks for it.
          return (query: SQL) => {
            const { sql } = target.run(query).getQuery();
            return sql === "select 1" ? { meta: { size_after: bytes } } : target.run(query);
          };
        },
      }) as Database,
    );
  full(9_400_000_000);
  expect(await send({}, "There is room")).toBe("accepted");
  full(9_500_000_000);
  expect(await send({}, "There is not")).toBe("try again later");
  expect(await stored()).toHaveLength(1);
});

test("an answer can go where the sender wants it, not to an address that nobody reads", async () => {
  const from = { From: "Contact form <noreply@shop.example>" };
  await send({ ...from, "Message-ID": "<1@x.example>", "Reply-To": '"Doe, Ann" <ann@example.net>, bo@example.net' }, "x");
  await send({ ...from, "Message-ID": "<2@x.example>", "Reply-To": "undisclosed" }, "x");
  await send({ ...from, "Message-ID": "<3@x.example>" }, "x");
  expect((await stored()).map(({ replyTo }) => replyTo)).toEqual([
    ['"Doe, Ann" <ann@example.net>', "bo@example.net"],
    [],
    [],
  ]);
});

test("the API takes and gives it as well, and an email sent twice stays one", async () => {
  const email = {
    from: "ann@example.net", message_id: "<order-1@example.net>", subject: "Hello", text: "Hi", to: "help@example.com",
  };
  // As the version before had it. Another hash would store the email a second time.
  expect((await parseInboundEmailInput(email)).contentSha256).toBe(
    "47efbd9a301881ea9d27e524f16fd5410b6a94d9cf580d3d3ed277474c27e443",
  );
  const withReplyTo = await parseInboundEmailInput({ ...email, reply_to: ["Bo <bo@example.net>"] });
  expect(withReplyTo.replyTo).toEqual(["Bo <bo@example.net>"]);
  await expect(parseInboundEmailInput({ ...email, reply_to: "nobody" })).rejects.toMatchObject({
    issues: [{ field: "reply_to.0" }],
  });
  const record = { ...withReplyTo, attachmentCount: 0, createdAt: new Date(0), id: "1", messageId: null };
  expect(inboundEmailApiBody(record).reply_to).toEqual(["bo@example.net"]);
  expect(inboundEmailSummaryApiBody(record).reply_to).toEqual(["bo@example.net"]);
});
