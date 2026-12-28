import { afterEach, beforeEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { installTestDatabase, type LocalDatabase } from "../src/db/local";
import {
  orgs,
  receivedEmailAttachments,
  receivedEmails,
} from "../src/db/schema";
import type { AttachmentStore } from "../src/lib/attachment-storage";
import {
  findLiveOrgForInboundRecipients,
  receiveInboundEmail,
  type ReceivedEmailRecord,
} from "../src/lib/inbound";
import {
  handleInboundEmail,
  type InboundEmailMessage,
} from "../worker/inbound-email";
import {
  seedOrg,
  seedVerifiedDomain,
  withLiveSmtpProvider,
} from "./helpers/d1-seed";

/*
 * Ported from inbound-envelope-postgres.test.mjs. The SES -> S3 poller
 * (processInboundS3Queue) is gone; Email Routing hands the worker the SMTP
 * envelope recipient as `message.to`, so the routing assertions now go through
 * worker/inbound-email.ts. The queueEmail half of the attachment-staging case
 * belongs to the messages port and is not repeated here.
 */

let local: LocalDatabase;
let restoreSmtp: () => void;
beforeEach(() => {
  local = installTestDatabase();
  restoreSmtp = withLiveSmtpProvider();
});
afterEach(() => {
  restoreSmtp();
  local.close();
});

function fakeMessage(raw: string, to: string) {
  const bytes = new TextEncoder().encode(raw);
  const rejections: string[] = [];
  const message: InboundEmailMessage = {
    raw: new Response(bytes).body as ReadableStream<Uint8Array>,
    rawSize: bytes.byteLength,
    setReject: (reason) => {
      rejections.push(reason);
    },
    to,
  };
  return { message, rejections };
}

test("BCC routing authorizes the envelope and preserves visible headers", async () => {
  const { db } = local;
  const orgId = await seedOrg(db, "Envelope test");
  const domainName = `${orgId}.example.net`;
  const domainId = await seedVerifiedDomain(db, orgId, domainName);
  const raw = [
    `Received: from sender.example by inbound-smtp.us-east-1.amazonaws.com for <hidden@${domainName}>; Tue, 27 Oct 2026 00:00:00 +0000`,
    "From: sender@example.org",
    "To: visible@unowned.example.org",
    "Subject: BCC delivery",
    `Message-ID: <${crypto.randomUUID()}@example.org>`,
    "Content-Type: text/plain",
    "",
    "Hello hidden recipient",
  ].join("\r\n");
  // Public ingestion must not trust a sender-supplied Received header as an override.
  await expect(
    receiveInboundEmail({
      payload: { email: raw },
      principal: { environment: "live", orgId },
    }),
  ).rejects.toMatchObject({ code: "DOMAIN_NOT_VERIFIED" });

  const { message, rejections } = fakeMessage(raw, `Hidden@${domainName}`);
  await handleInboundEmail(message);
  expect(rejections).toEqual([]);
  const rows = await db
    .select()
    .from(receivedEmails)
    .where(eq(receivedEmails.orgId, orgId));
  expect(rows).toHaveLength(1);
  expect(rows[0].domainId).toBe(domainId);
  expect(rows[0].environment).toBe("live");
  expect(rows[0].to).toEqual(["visible@unowned.example.org"]);
  expect(rows[0].bcc).toEqual([]);
});

test("multi-recipient mail routes via the envelope recipient named in Cc", async () => {
  const { db } = local;
  const orgId = await seedOrg(db, "Multi-recipient Cc test");
  const domainName = `${orgId}.example.net`;
  const domainId = await seedVerifiedDomain(db, orgId, domainName);
  const raw = [
    "From: sender@example.org",
    "To: external@unowned.example.org",
    `Cc: support@${domainName}`,
    "Subject: Multi-recipient Cc delivery",
    `Message-ID: <${crypto.randomUUID()}@example.org>`,
    "Content-Type: text/plain",
    "",
    "Hello Cc recipient",
  ].join("\r\n");
  const { message, rejections } = fakeMessage(raw, `support@${domainName}`);
  await handleInboundEmail(message);
  expect(rejections).toEqual([]);
  const rows = await db
    .select()
    .from(receivedEmails)
    .where(eq(receivedEmails.orgId, orgId));
  expect(rows).toHaveLength(1);
  expect(rows[0].domainId).toBe(domainId);
  expect(rows[0].to).toEqual(["external@unowned.example.org"]);
  expect(rows[0].cc).toEqual([`support@${domainName}`]);
});

test("multi-recipient inbound mail spanning two verified orgs fails closed", async () => {
  const { db } = local;
  const orgA = await seedOrg(db, "Cross-org A");
  const orgB = await seedOrg(db, "Cross-org B");
  const domainNameA = `${orgA}.example.net`;
  const domainNameB = `${orgB}.example.net`;
  await seedVerifiedDomain(db, orgA, domainNameA);
  await seedVerifiedDomain(db, orgB, domainNameB);

  expect(
    await findLiveOrgForInboundRecipients([
      `first@${domainNameA}`,
      `second@${domainNameB}`,
    ]),
  ).toBeNull();
  expect(await findLiveOrgForInboundRecipients([`first@${domainNameA}`])).toBe(
    orgA,
  );
  expect(
    await findLiveOrgForInboundRecipients(["nobody@unowned.example.org"]),
  ).toBeNull();
  for (const orgId of [orgA, orgB]) {
    expect(
      await db
        .select()
        .from(receivedEmails)
        .where(eq(receivedEmails.orgId, orgId)),
    ).toHaveLength(0);
  }
});

test("receiveInboundEmail stages attachments before the batch and cleans up on replay or DB failure", async () => {
  const { db } = local;
  const orgId = await seedOrg(db, "Attachment staging test");
  const blobs = new Map<string, Buffer>();
  const puts: string[] = [];
  const deletes: string[] = [];
  let batches = 0;
  const timeline: string[] = [];
  const originalBatch = local.db.batch.bind(local.db);
  local.db.batch = (async (statements: Parameters<typeof originalBatch>[0]) => {
    batches += 1;
    timeline.push("batch");
    return originalBatch(statements);
  }) as unknown as typeof local.db.batch;
  const store: AttachmentStore = {
    delete: async (key) => {
      deletes.push(key);
      blobs.delete(key);
    },
    put: async ({ content, storageKey }) => {
      timeline.push("put");
      puts.push(storageKey);
      blobs.set(storageKey, Buffer.from(content));
    },
    read: async (key) => blobs.get(key) as Buffer,
  };
  const mime = [
    "From: sender@example.org",
    "To: reader@example.net",
    "Subject: Inbound attachment staging",
    `Message-ID: <${crypto.randomUUID()}@example.org>`,
    "MIME-Version: 1.0",
    'Content-Type: multipart/mixed; boundary="stage-bound"',
    "",
    "--stage-bound",
    "Content-Type: text/plain; charset=utf-8",
    "",
    "Body text",
    "--stage-bound",
    'Content-Type: text/plain; name="note.txt"',
    "Content-Transfer-Encoding: base64",
    'Content-Disposition: attachment; filename="note.txt"',
    "",
    Buffer.from("hello inbound").toString("base64"),
    "--stage-bound--",
    "",
  ].join("\r\n");

  const stored = (await receiveInboundEmail({
    attachmentStore: store,
    payload: { email: mime },
    principal: { environment: "test", orgId },
  })) as ReceivedEmailRecord;
  expect(stored.replayed).toBe(false);
  expect(timeline).toEqual(["put", "batch"]);
  expect(blobs.size).toBe(1);
  const [row] = await db
    .select()
    .from(receivedEmailAttachments)
    .where(eq(receivedEmailAttachments.receivedEmailId, stored.id));
  expect(row).toBeDefined();
  expect(blobs.has(row.storageKey)).toBe(true);

  // A duplicate trips the unique index inside the batch; the newly staged blob is deleted.
  const replayed = (await receiveInboundEmail({
    attachmentStore: store,
    payload: { email: mime },
    principal: { environment: "test", orgId },
  })) as ReceivedEmailRecord;
  expect(replayed.replayed).toBe(true);
  expect(replayed.id).toBe(stored.id);
  expect(puts).toHaveLength(2);
  expect(deletes).toHaveLength(1);
  expect(blobs.size).toBe(1);
  expect(blobs.has(row.storageKey)).toBe(true);

  // A DB failure (missing org FK) also deletes the newly staged blob.
  await expect(
    receiveInboundEmail({
      attachmentStore: store,
      payload: { email: mime },
      principal: { environment: "test", orgId: crypto.randomUUID() },
    }),
  ).rejects.toThrow();
  expect(puts).toHaveLength(3);
  expect(deletes).toHaveLength(2);
  expect(blobs.size).toBe(1);
  expect(batches).toBe(3);
  expect((await db.select().from(orgs)).length).toBe(1);
});
