import { afterEach, beforeEach, test } from "bun:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { installTestDatabase, type LocalDatabase } from "../src/db/local";
import { apiKeys, messages, orgMembers, orgs, users } from "../src/db/schema";
import { GET as getPixel } from "../src/app/o/[messageId]/[pixel]/route";
import { listMessageEvents } from "../src/lib/message-events";
import { queueEmail } from "../src/lib/messages";
import { getOpenTrackingSettings, updateOpenTrackingSettings } from "../src/lib/open-tracking";

let local: LocalDatabase;
const previous = {
  publicUrl: process.env.PAPERBOY_PUBLIC_URL,
  signingKey: process.env.PAPERBOY_OPEN_TRACKING_SIGNING_KEY,
};
function restore(name: string, value: string | undefined) {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}
beforeEach(() => {
  local = installTestDatabase();
  process.env.PAPERBOY_OPEN_TRACKING_SIGNING_KEY = Buffer.alloc(32, 9).toString("base64");
  process.env.PAPERBOY_PUBLIC_URL = "https://paperboy.example";
});
afterEach(() => {
  local.close();
  restore("PAPERBOY_OPEN_TRACKING_SIGNING_KEY", previous.signingKey);
  restore("PAPERBOY_PUBLIC_URL", previous.publicUrl);
});

test("open tracking is opt-in and two pixel GETs create one UTC event", async () => {
  const { db } = local;
  const orgId = randomUUID();
  const apiKeyId = randomUUID();
  const userId = `open-tracking-user-${randomUUID()}`;
  const principal = {
  actorUserId: userId,
  apiKeyId,
  environment: "test" as const,
  orgId,
  scopes: null,
  };

  await db.insert(orgs).values({ id: orgId, name: "Open tracking proof" });
  await db.insert(users).values({
    email: `${randomUUID()}@example.com`,
    id: userId,
    name: "Open tracking operator",
    timezone: "Australia/Sydney",
  });
  await db.insert(orgMembers).values({ orgId, role: "owner", userId });
  await db.insert(apiKeys).values({
    createdByUserId: userId,
    environment: "test",
    id: apiKeyId,
    keyHash: `hash-${randomUUID()}`,
    keyId: `key-${randomUUID()}`,
    name: "Open tracking test key",
    orgId,
  });

  const untracked = await queueEmail({
    payload: {
      from: "news@example.com",
      html: "<html><body><p>Default off</p></body></html>",
      subject: "Default off",
      to: "reader@example.net",
    },
    principal,
  });
  const [untrackedRow] = await db
    .select({
      html: messages.html,
      openTrackingEnabled: messages.openTrackingEnabled,
    })
    .from(messages)
    .where(eq(messages.id, untracked.id));
  assert.equal(untrackedRow.openTrackingEnabled, false);
  assert.doesNotMatch(untrackedRow.html ?? "", /\/o\//);

  const changedAt = new Date("2026-08-24T01:02:03.456Z");
  const setting = await updateOpenTrackingSettings({
    actorUserId: userId,
    now: changedAt,
    orgId,
    payload: { enabled: true },
  });
  assert.deepEqual(setting, { enabled: true, updatedAt: changedAt });

  const tracked = await queueEmail({
    payload: {
      from: "news@example.com",
      html: "<html><body><p>Tracked edition</p></body></html>",
      subject: "Tracked",
      to: "reader@example.net",
    },
    principal,
  });
  const [trackedRow] = await db
    .select({
      html: messages.html,
      openTrackingEnabled: messages.openTrackingEnabled,
    })
    .from(messages)
    .where(eq(messages.id, tracked.id));
  assert.equal(trackedRow.openTrackingEnabled, true);
  assert.ok(trackedRow.html);
  const source = /src="([^"]+\/o\/[^"]+\.gif)"/.exec(trackedRow.html)?.[1];
  assert.ok(source);
  const pixelUrl = new URL(source);
  assert.equal(pixelUrl.origin, "https://paperboy.example");
  const [, routePrefix, messageId, pixel] = pixelUrl.pathname.split("/");
  assert.equal(routePrefix, "o");
  assert.equal(messageId, tracked.id);

  // Event sequence is ms-based with a random suffix (message-events.ts), so
  // keep the open out of the queued event's millisecond.
  await Bun.sleep(2);
  const context = { params: Promise.resolve({ messageId, pixel }) };
  const [first, second] = await Promise.all([
    getPixel(new Request(pixelUrl), context),
    getPixel(new Request(pixelUrl), context),
  ]);
  assert.equal(first.status, 200);
  assert.equal(second.status, 200);
  assert.equal(first.headers.get("Content-Type"), "image/gif");
  assert.deepEqual(
    Buffer.from(await first.arrayBuffer()),
    Buffer.from(await second.arrayBuffer()),
  );

  const timeline = await listMessageEvents({
    actorUserId: userId,
    environment: "test",
    messageId: tracked.id,
    orgId,
  });
  assert.deepEqual(timeline.map((event) => event.type), ["queued", "opened"]);
  assert.equal(timeline[1].createdAt.toISOString().endsWith("Z"), true);
  assert.deepEqual(timeline[1].data, {});

  const invalid = await getPixel(new Request(pixelUrl), {
    params: Promise.resolve({ messageId, pixel: `invalid.gif` }),
  });
  assert.equal(invalid.status, 200);
  assert.equal(
    (
      await listMessageEvents({
        actorUserId: userId,
        environment: "test",
        messageId: tracked.id,
        orgId,
      })
    ).filter((event) => event.type === "opened").length,
    1,
  );

  const textOnly = await queueEmail({
    payload: {
      from: "news@example.com",
      subject: "Text only",
      text: "No pixel here",
      to: "reader@example.net",
    },
    principal,
  });
  const [textOnlyRow] = await db
    .select({
      html: messages.html,
      openTrackingEnabled: messages.openTrackingEnabled,
    })
    .from(messages)
    .where(eq(messages.id, textOnly.id));
  assert.equal(textOnlyRow.html, null);
  assert.equal(textOnlyRow.openTrackingEnabled, false);

  await db
    .update(orgMembers)
    .set({ role: "member" })
    .where(eq(orgMembers.orgId, orgId));
  assert.equal(
    (
      await getOpenTrackingSettings({
        actorUserId: userId,
        orgId,
      })
    ).enabled,
    true,
  );
  await assert.rejects(
    updateOpenTrackingSettings({
      actorUserId: userId,
      orgId,
      payload: { enabled: false },
    }),
    (error: any) => error?.code === "FORBIDDEN",
  );
  // Unauthorized update never mutated openTrackingEnabled and auth beats payload validation.
  assert.equal((await getOpenTrackingSettings({ actorUserId: userId, orgId })).enabled, true);
  await assert.rejects(
    updateOpenTrackingSettings({
      actorUserId: userId,
      orgId,
      payload: { enabled: "bad" },
    }),
    (error: any) => error?.code === "FORBIDDEN",
  );

  // Authorized update commits in one single D1 batch.
  await db
    .update(orgMembers)
    .set({ role: "owner" })
    .where(eq(orgMembers.orgId, orgId));
  let batchCalls = 0;
  let standaloneStatements = 0;
  let insideBatch = false;
  const originalBatch = local.db.batch.bind(local.db);
  const originalQuery = local.sqlite.query.bind(local.sqlite);
  (local.db as unknown as { batch: typeof local.db.batch }).batch = (async (
    statements: Parameters<typeof local.db.batch>[0],
  ) => {
    batchCalls += 1;
    insideBatch = true;
    try {
      return await originalBatch(statements);
    } finally {
      insideBatch = false;
    }
  }) as unknown as typeof local.db.batch;
  local.sqlite.query = ((...args: Parameters<typeof local.sqlite.query>) => {
    if (!insideBatch) standaloneStatements += 1;
    return originalQuery(...args);
  }) as typeof local.sqlite.query;
  try {
    const disabled = await updateOpenTrackingSettings({
      actorUserId: userId,
      orgId,
      payload: { enabled: false },
    });
    assert.equal(disabled.enabled, false);
    assert.equal(batchCalls, 1);
    assert.equal(standaloneStatements, 0);
  } finally {
    (local.db as unknown as { batch: typeof local.db.batch }).batch = originalBatch;
    local.sqlite.query = originalQuery;
  }
});
