import { afterEach, beforeEach, expect, test } from "bun:test";
import { installTestDatabase, type LocalDatabase } from "../src/db/local";
import {
  messageAttachments,
  messages,
  receivedEmailAttachments,
  receivedEmails,
} from "../src/db/schema";
import { parseInboundMime } from "../src/lib/inbound-core";
import { loadMessageAttachments } from "../src/lib/stored-message-attachments";
import {
  attachmentStorageKey,
  type AttachmentStore,
} from "../src/lib/attachment-storage";
import { createHash } from "node:crypto";
import { seedOrg } from "./helpers/d1-seed";

let local: LocalDatabase;
beforeEach(() => {
  local = installTestDatabase();
});
afterEach(() => local.close());

/*
 * Ported from cid-storage-postgres.test.mjs. The original first case drove the
 * outbound path through queueEmail, which belongs to the messages port (still
 * on db.transaction). Here the stored row is written directly and read back
 * through loadMessageAttachments, which covers the storage half: the
 * content_id CHECK constraint and the integrity-checked reload.
 */
test("CID labels including U+0085 survive D1 storage and reconstruction", async () => {
  const { db } = local;
  const orgId = await seedOrg(db, "CID locale regression");
  const blobs = new Map<string, Buffer>();
  const attachmentStore: AttachmentStore = {
    delete: async (key) => {
      blobs.delete(key);
    },
    put: async ({ content, storageKey }) => {
      blobs.set(storageKey, content);
    },
    read: async (key) => blobs.get(key) as Buffer,
  };
  // The CI renderer printed this scalar as ^E; assert its actual wire bytes.
  expect("\u0085".codePointAt(0)).toBe(133);
  expect(Buffer.from("\u0085").toString("hex")).toBe("c285");
  const content = Buffer.from("image");
  const sha = createHash("sha256").update(content).digest("hex");
  for (const contentId of [
    "\u0085",
    "logo\u0085@example",
    "\u0080",
    "\u009f",
    "café/画像/📨",
    "é",
    "e\u0301",
    "\u200b",
    "\ufffd",
    "\uffff",
  ]) {
    const [message] = await db
      .insert(messages)
      .values({
        from: "sender@example.com",
        orgId,
        subject: "CID",
        textBody: "Image",
        to: ["reader@example.net"],
      })
      .returning();
    const attachmentId = crypto.randomUUID();
    const storageKey = attachmentStorageKey({
      attachmentId,
      messageId: message.id,
      orgId,
    });
    await attachmentStore.put({ content, storageKey });
    const [stored] = await db
      .insert(messageAttachments)
      .values({
        byteSize: content.length,
        contentId,
        contentSha256: sha,
        contentType: "image/png",
        filename: "logo.png",
        id: attachmentId,
        messageId: message.id,
        position: 0,
        storageKey,
      })
      .returning();
    expect(stored.contentId).toBe(contentId);
    const [loaded] = await loadMessageAttachments({
      attachmentStore,
      messageId: message.id,
    });
    expect(loaded.contentId).toBe(contentId);
    expect(loaded.content).toEqual(content);
  }
});

test("inbound CID storage preserves parsed NEL, semicolons and internal Unicode whitespace", async () => {
  const { db } = local;
  const orgId = await seedOrg(db, "Inbound CID locale regression");
  for (const contentId of [
    "\u0085",
    "logo;part",
    "logo\u00a0part",
    "logo\ufeffpart",
  ]) {
    const parsed = await parseInboundMime(
      [
        "From: sender@example.com",
        "To: reader@example.net",
        "Subject: CID",
        "MIME-Version: 1.0",
        'Content-Type: multipart/mixed; boundary="cid-test"',
        "",
        "--cid-test",
        "Content-Type: text/plain",
        "",
        "Image",
        "--cid-test",
        'Content-Type: image/png; name="logo.png"',
        "Content-Transfer-Encoding: base64",
        'Content-Disposition: inline; filename="logo.png"',
        `Content-ID: ${contentId}`,
        "",
        "aW1hZ2U=",
        "--cid-test--",
        "",
      ].join("\r\n"),
    );
    expect(parsed.attachments[0].contentId).toBe(contentId);
    const [email] = await db
      .insert(receivedEmails)
      .values({
        contentSha256: parsed.contentSha256,
        environment: "test",
        from: parsed.from,
        orgId,
        subject: parsed.subject,
        textBody: parsed.text,
        to: parsed.to,
      })
      .returning();
    const attachment = parsed.attachments[0];
    const [stored] = await db
      .insert(receivedEmailAttachments)
      .values({
        byteSize: attachment.size,
        contentId: attachment.contentId,
        contentSha256: attachment.contentSha256,
        contentType: attachment.contentType,
        filename: attachment.filename,
        position: 0,
        receivedEmailId: email.id,
        storageKey: crypto.randomUUID(),
      })
      .returning();
    expect(stored.contentId).toBe(contentId);
  }
});
