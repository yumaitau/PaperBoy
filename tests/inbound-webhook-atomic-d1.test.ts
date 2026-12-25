import { afterEach, beforeEach, expect, test } from "bun:test";
import { and, eq } from "drizzle-orm";
import { installTestDatabase, type LocalDatabase } from "../src/db/local";
import {
  apiKeys,
  orgMembers,
  receivedEmailAttachments,
  receivedEmails,
  webhookDeliveries,
  webhookEndpoints,
} from "../src/db/schema";
import { generateApiKey } from "../src/lib/api-key-crypto";
import type { AttachmentStore } from "../src/lib/attachment-storage";
import { AuthorizationError } from "../src/lib/authorization";
import {
  receiveInboundEmail,
  type ReceivedEmailRecord,
} from "../src/lib/inbound";
import { interleaveBeforeNextBatch } from "./d1-test-helpers";
import { seedMember, seedOrg } from "./helpers/d1-seed";

let local: LocalDatabase;
beforeEach(() => {
  local = installTestDatabase();
});
afterEach(() => local.close());

test("inbound email, attachments and webhook outbox row commit atomically and replay once", async () => {
  const { db, sqlite } = local;
  const orgId = await seedOrg(db, "Inbound batch regression");
  await db.insert(webhookEndpoints).values({
    encryptedSecret: "integration-only-secret-placeholder-32",
    orgId,
    url: "https://example.org/hook1",
  });
  const blobs = new Map<string, Buffer>();
  const deleted: string[] = [];
  const attachmentStore: AttachmentStore = {
    delete: async (key) => {
      deleted.push(key);
      blobs.delete(key);
    },
    put: async ({ content, storageKey }) => {
      blobs.set(storageKey, content);
    },
    read: async (key) => blobs.get(key) as Buffer,
  };
  const mime = [
    "From: sender@example.org",
    "To: reader@example.net",
    "Subject: Atomic inbound",
    `Message-ID: <${crypto.randomUUID()}@example.org>`,
    "MIME-Version: 1.0",
    'Content-Type: multipart/mixed; boundary="atomic"',
    "",
    "--atomic",
    "Content-Type: text/plain",
    "",
    "Hello",
    "--atomic",
    'Content-Type: text/plain; name="note.txt"',
    "Content-Transfer-Encoding: base64",
    'Content-Disposition: attachment; filename="note.txt"',
    "",
    Buffer.from("hello inbound").toString("base64"),
    "--atomic--",
    "",
  ].join("\r\n");
  const input = {
    attachmentStore,
    payload: { email: mime },
    principal: { environment: "test" as const, orgId },
  };
  const rows = () =>
    db.select().from(receivedEmails).where(eq(receivedEmails.orgId, orgId));
  const deliveries = () =>
    db
      .select()
      .from(webhookDeliveries)
      .where(eq(webhookDeliveries.orgId, orgId));

  // A real SQLite failure on the last batch statement must roll back the email
  // and attachment rows written earlier in the same batch.
  sqlite.exec(`create trigger paperboy_inbound_failure before insert on webhook_deliveries
    when new.org_id = '${orgId}' begin select raise(abort, 'injected webhook failure'); end`);
  await expect(receiveInboundEmail(input)).rejects.toThrow();
  expect(await rows()).toHaveLength(0);
  expect(await db.select().from(receivedEmailAttachments)).toHaveLength(0);
  expect(await deliveries()).toHaveLength(0);
  expect(blobs.size).toBe(0);
  expect(deleted).toHaveLength(1);
  sqlite.exec("drop trigger paperboy_inbound_failure");

  const stored = (await receiveInboundEmail(input)) as ReceivedEmailRecord;
  expect(stored.replayed).toBe(false);
  const replay = (await receiveInboundEmail(input)) as ReceivedEmailRecord;
  expect(replay.id).toBe(stored.id);
  expect(replay.replayed).toBe(true);
  expect(await rows()).toHaveLength(1);
  const attachments = await db.select().from(receivedEmailAttachments);
  expect(attachments).toHaveLength(1);
  expect(blobs.size).toBe(1);
  expect(blobs.has(attachments[0].storageKey)).toBe(true);
  const hooks = await deliveries();
  expect(hooks).toHaveLength(1);
  expect(
    hooks.every(
      (hook) => hook.receivedEmailId === stored.id && hook.status === "queued",
    ),
  ).toBe(true);
  const body = JSON.parse(hooks[0].body);
  expect(Object.keys(body)).toEqual(["created_at", "data", "type"]);
  expect(body.type).toBe("email.received");
  expect(body.created_at).toBe(stored.createdAt.toISOString());
  expect(body.data.email_id).toBe(stored.id);
});

test("API-key receiveInboundEmail fails closed and cleans up attachments on concurrent demotion or key revocation", async () => {
  const { db } = local;
  const orgId = await seedOrg(db, "Inbound TOCTOU");
  const userId = await seedMember(db, [orgId]);
  const apiKeyId = crypto.randomUUID();
  const key = generateApiKey("test");
  await db.insert(apiKeys).values({
    createdByUserId: userId,
    environment: "test",
    id: apiKeyId,
    keyHash: key.keyHash,
    keyId: key.keyId,
    name: "Inbound key",
    orgId,
  });
  await db.insert(webhookEndpoints).values({
    encryptedSecret: "integration-only-secret-placeholder-32",
    orgId,
    url: "https://example.org/inbound-hook",
  });

  const blobs = new Map<string, Buffer>();
  const attachmentStore: AttachmentStore = {
    delete: async (storageKey) => {
      blobs.delete(storageKey);
    },
    put: async ({ content, storageKey }) => {
      blobs.set(storageKey, content);
    },
    read: async (storageKey) => blobs.get(storageKey) as Buffer,
  };
  const makeMime = () =>
    [
      "From: sender@example.org",
      "To: reader@example.net",
      "Subject: Race inbound",
      `Message-ID: <${crypto.randomUUID()}@example.org>`,
      "MIME-Version: 1.0",
      'Content-Type: multipart/mixed; boundary="race"',
      "",
      "--race",
      "Content-Type: text/plain",
      "",
      "Hello",
      "--race",
      'Content-Type: text/plain; name="note.txt"',
      "Content-Transfer-Encoding: base64",
      'Content-Disposition: attachment; filename="note.txt"',
      "",
      Buffer.from("secret inbound").toString("base64"),
      "--race--",
      "",
    ].join("\r\n");

  // 1. Concurrent creator demotion before write batch.
  const demoteRace = interleaveBeforeNextBatch(local, async () => {
    await db
      .update(orgMembers)
      .set({ role: "member" })
      .where(and(eq(orgMembers.orgId, orgId), eq(orgMembers.userId, userId)));
  });
  try {
    await expect(
      receiveInboundEmail({
        attachmentStore,
        payload: { email: makeMime() },
        principal: { actorUserId: userId, apiKeyId, environment: "test", orgId },
      }),
    ).rejects.toBeInstanceOf(AuthorizationError);
  } finally {
    demoteRace.restore();
  }
  expect(demoteRace.fired()).toBe(true);
  expect(blobs.size).toBe(0);
  expect(await db.select().from(receivedEmails)).toHaveLength(0);
  expect(await db.select().from(receivedEmailAttachments)).toHaveLength(0);
  expect(await db.select().from(webhookDeliveries)).toHaveLength(0);

  // 2. Concurrent API key revocation before write batch.
  await db
    .update(orgMembers)
    .set({ role: "admin" })
    .where(and(eq(orgMembers.orgId, orgId), eq(orgMembers.userId, userId)));
  const revokeRace = interleaveBeforeNextBatch(local, async () => {
    await db
      .update(apiKeys)
      .set({ revokedAt: new Date() })
      .where(eq(apiKeys.id, apiKeyId));
  });
  try {
    await expect(
      receiveInboundEmail({
        attachmentStore,
        payload: { email: makeMime() },
        principal: { actorUserId: userId, apiKeyId, environment: "test", orgId },
      }),
    ).rejects.toBeInstanceOf(AuthorizationError);
  } finally {
    revokeRace.restore();
  }
  expect(revokeRace.fired()).toBe(true);
  expect(blobs.size).toBe(0);
  expect(await db.select().from(receivedEmails)).toHaveLength(0);
  expect(await db.select().from(receivedEmailAttachments)).toHaveLength(0);
  expect(await db.select().from(webhookDeliveries)).toHaveLength(0);

  // 3. Explicit null actorUserId fails closed before parsing or staging attachments.
  let putCalled = false;
  await expect(
    receiveInboundEmail({
      attachmentStore: {
        ...attachmentStore,
        put: async (entry) => {
          putCalled = true;
          return attachmentStore.put(entry);
        },
      },
      payload: { email: makeMime() },
      principal: { actorUserId: null, apiKeyId, environment: "test", orgId },
    }),
  ).rejects.toBeInstanceOf(AuthorizationError);
  expect(putCalled).toBe(false);
});
