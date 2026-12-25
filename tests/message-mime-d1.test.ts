import { afterEach, beforeEach, expect, test } from "bun:test";
import { simpleParser } from "mailparser";
import type { LocalDatabase } from "../src/db/local";
import { apiKeys } from "../src/db/schema";
import { generateApiKey } from "../src/lib/api-key-crypto";
import type { AttachmentStore } from "../src/lib/attachment-storage";
import { AuthorizationError } from "../src/lib/authorization";
import { getMessageDetailWithEvents } from "../src/lib/message-events";
import { buildOwnerMessageMime } from "../src/lib/message-mime";
import { queueEmail } from "../src/lib/messages";
import { MessageStatusError } from "../src/lib/message-status-core";
import { installD1TestDatabase, rejection, seedOrgUsers } from "./d1-test-helpers";

let local: LocalDatabase;

beforeEach(() => {
  local = installD1TestDatabase();
});

afterEach(() => local.close());

test("buildOwnerMessageMime preserves Reply-To/BCC, uses 3 SELECTs, redacts invites, and isolates tenants", async () => {
  const { db } = local;
  const orgId = crypto.randomUUID();
  const otherOrgId = crypto.randomUUID();
  const ownerId = crypto.randomUUID();
  const adminId = crypto.randomUUID();
  const otherOwnerId = crypto.randomUUID();
  const apiKeyId = crypto.randomUUID();
  const key = generateApiKey("test");

  await seedOrgUsers(local, {
    members: [
      { orgId, role: "owner", userId: ownerId },
      { orgId, role: "admin", userId: adminId },
      { orgId: otherOrgId, role: "owner", userId: otherOwnerId },
    ],
    orgs: [orgId, otherOrgId],
  });
  await db.insert(apiKeys).values({
    createdByUserId: ownerId,
    environment: "test",
    id: apiKeyId,
    keyHash: key.keyHash,
    keyId: key.keyId,
    name: "MIME archive key",
    orgId,
  });

  const blobs = new Map<string, Buffer>();
  let storeReads = 0;
  const store: AttachmentStore = {
    async delete(storageKey) {
      blobs.delete(storageKey);
    },
    async put({ content, storageKey }) {
      blobs.set(storageKey, Buffer.from(content));
    },
    async read(storageKey) {
      storeReads += 1;
      const bytes = blobs.get(storageKey);
      if (!bytes) throw new Error("missing blob");
      return bytes;
    },
  };

  const principal = {
    actorUserId: ownerId,
    apiKeyId,
    environment: "test" as const,
    orgId,
    scopes: null,
  };

  const queued = await queueEmail({
    attachmentStore: store,
    payload: {
      attachments: [
        {
          content: Buffer.from("archive file bytes").toString("base64"),
          content_type: "text/plain",
          filename: "notes.txt",
        },
      ],
      bcc: ["audit@example.net"],
      cc: ["cc@example.net"],
      from: "News <editor@example.com>",
      html: "<p>Morning edition</p>",
      reply_to: "replies@example.com",
      subject: "Owner archive test",
      text: "Morning edition",
      to: "reader@example.net",
    },
    principal,
  });

  let selectCount = 0;
  let batchCount = 0;
  const originalSelect = db.select.bind(db);
  const originalBatch = db.batch.bind(db);
  db.select = ((...args: Parameters<typeof db.select>) => {
    selectCount += 1;
    return originalSelect(...args);
  }) as typeof db.select;
  db.batch = ((...args: Parameters<typeof db.batch>) => {
    batchCount += 1;
    return originalBatch(...args);
  }) as unknown as typeof db.batch;
  let mime: Buffer;
  try {
    mime = await buildOwnerMessageMime({
      actorUserId: ownerId,
      attachmentStore: store,
      messageId: queued.id,
      orgId,
    });
  } finally {
    db.select = originalSelect;
    db.batch = originalBatch;
  }

  // 1 orgMembers + 1 messages + 1 messageAttachments in one D1 batch (1 RT).
  expect(selectCount).toBe(3);
  expect(batchCount).toBe(1);
  expect(storeReads).toBe(1);

  const parsed = await simpleParser(mime);
  expect(parsed.subject).toBe("Owner archive test");
  expect(parsed.replyTo?.text).toContain("replies@example.com");
  expect(
    Array.isArray(parsed.bcc)
      ? parsed.bcc.map((b) => b.text).join(",")
      : parsed.bcc?.text,
  ).toContain("audit@example.net");
  expect(parsed.attachments).toHaveLength(1);
  expect(parsed.attachments[0]?.filename).toBe("notes.txt");

  // Non-owner cannot download MIME.
  await expect(
    buildOwnerMessageMime({
      actorUserId: adminId,
      attachmentStore: store,
      messageId: queued.id,
      orgId,
    }),
  ).rejects.toBeInstanceOf(AuthorizationError);

  // Cross-tenant owner gets MESSAGE_NOT_FOUND and must never touch R2 storage.
  const readsBeforeCrossTenant = storeReads;
  const crossError = await rejection(
    buildOwnerMessageMime({
      actorUserId: otherOwnerId,
      attachmentStore: store,
      messageId: queued.id,
      orgId: otherOrgId,
    }),
  );
  expect(
    crossError instanceof MessageStatusError &&
      crossError.code === "MESSAGE_NOT_FOUND",
  ).toBe(true);
  expect(storeReads).toBe(readsBeforeCrossTenant);

  // Invitation emails remain redacted in owner MIME archives.
  const invite = await queueEmail({
    payload: {
      from: "editor@example.com",
      html: '<a href="https://paperboy.example/invite/super-secret-token">Accept</a>',
      subject: "Invite",
      tags: [{ name: "organization_invite", value: "1" }],
      text: "https://paperboy.example/invite/super-secret-token",
      to: "invitee@example.net",
    },
    principal,
  });
  const inviteMime = await buildOwnerMessageMime({
    actorUserId: ownerId,
    attachmentStore: store,
    messageId: invite.id,
    orgId,
  });
  expect(inviteMime.toString("utf8")).not.toContain("super-secret-token");

  // getMessageDetailWithEvents loads drawer detail + timeline in 4 SELECTs (down from 8).
  selectCount = 0;
  db.select = ((...args: Parameters<typeof db.select>) => {
    selectCount += 1;
    return originalSelect(...args);
  }) as typeof db.select;
  let drawer: Awaited<ReturnType<typeof getMessageDetailWithEvents>>;
  try {
    drawer = await getMessageDetailWithEvents({
      actorUserId: adminId,
      messageId: queued.id,
      orgId,
    });
  } finally {
    db.select = originalSelect;
  }
  expect(selectCount).toBe(4);
  expect(drawer.message.id).toBe(queued.id);
  expect(drawer.message.attachments).toHaveLength(1);
  expect(drawer.events.map((e) => e.type)).toEqual(["queued"]);
});
