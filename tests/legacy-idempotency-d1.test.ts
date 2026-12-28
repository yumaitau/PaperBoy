import { afterAll, afterEach, beforeAll, setSystemTime, test } from "bun:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { installTestDatabase, type LocalDatabase } from "../src/db/local";
import {
  apiKeys,
  emailSuppressions,
  events,
  messageAttachments,
  messages,
  orgMembers,
  orgs,
  users,
} from "../src/db/schema";
import { generateApiKey } from "../src/lib/api-key-crypto";
import { handleSendEmailRequest } from "../src/lib/email-http";
import { queueEmail } from "../src/lib/messages";
import { interleaveBeforeNextBatch } from "./d1-test-helpers";

const cutoffVariable = "PAPERBOY_LEGACY_IDEMPOTENCY_BEFORE";
const sha256 = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");

const payload = {
  from: "News <news@example.com>",
  to: ["reader@example.net"],
  cc: ["copy@example.net"],
  bcc: ["blind@example.net"],
  reply_to: ["replies@example.com"],
  headers: { "X-Campaign": "legacy" },
  subject: "Legacy replay regression",
  html: "<p>Original content</p>",
  text: "Original content",
  tags: [{ name: "campaign", value: "legacy" }],
};

// Independent, frozen v1 wire format for these already-normalized fixtures.
// Do not use the production parser or either production hash/matching helper:
// doing so would silently turn old records into whatever the new writer emits.
function canonicalFixture(body: any, scheduledAt: string | null) {
  return JSON.stringify({
    from: body.from,
    html: body.html ?? null,
    replyTo: body.reply_to ?? [],
    cc: body.cc ?? [],
    bcc: body.bcc ?? [],
    headers: body.headers ?? {},
    scheduledAt,
    subject: body.subject,
    tags: body.tags ?? [],
    text: body.text ?? null,
    to: typeof body.to === "string" ? [body.to] : body.to,
    ...(body.attachments?.length ? {
      attachments: body.attachments.map((attachment: any) => {
        const bytes = Buffer.from(attachment.content, "base64");
        return {
          contentId: attachment.content_id ?? null,
          contentSha256: sha256(bytes),
          contentType: attachment.content_type,
          filename: attachment.filename,
          size: bytes.length,
        };
      }),
    } : {}),
  });
}

function legacyIdentity(body: any, createdAt: Date) {
  const requested = body.scheduled_at ? new Date(body.scheduled_at) : null;
  const scheduledAt = requested && requested.getTime() > createdAt.getTime() + 60_000
    ? requested.toISOString()
    : null;
  return {
    requestHash: sha256(canonicalFixture(body, scheduledAt)),
    scheduledAt: scheduledAt ? new Date(scheduledAt) : null,
  };
}

function expectedV2Hash(body: any) {
  const scheduledAt = body.scheduled_at ? new Date(body.scheduled_at).toISOString() : null;
  return sha256(`paperboy:email-request:v2\0${canonicalFixture(body, scheduledAt)}`);
}

let local: LocalDatabase;
let db: LocalDatabase["db"];
const previousCutoff = process.env[cutoffVariable];
const orgId = randomUUID();
const userId = `legacy-idempotency-${randomUUID()}`;
const credentials = [generateApiKey("test"), generateApiKey("test")];
const principals = credentials.map(() => ({
  actorUserId: userId,
  apiKeyId: randomUUID(),
  environment: "test" as const,
  orgId,
  scopes: null,
}));
const attachmentStore: any = {
  put: async () => assert.fail("A replay must not write attachment bytes"),
  get: async () => assert.fail("A replay must not read attachment bytes"),
  read: async () => assert.fail("A replay must not read attachment bytes"),
  delete: async () => assert.fail("A replay must not delete attachment bytes"),
};
const queue = (body: any, key: string, principal = principals[0]) =>
  queueEmail({ attachmentStore, idempotencyKey: key, payload: body, principal });
const dependencies: any = {
  authenticate: async (request: Request) => {
    const token = request.headers.get("authorization");
    const index = credentials.findIndex((entry) => token === `Bearer ${entry.rawKey}`);
    return principals[index] ?? null;
  },
  queue: (input: any) => queueEmail({ ...input, attachmentStore }),
};
async function send(body: any, key: string, keyIndex = 0, keyInBody = false) {
  const response = await handleSendEmailRequest(
    new Request("https://paperboy.test/api/v1/emails", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${credentials[keyIndex].rawKey}`,
        "Content-Type": "application/json",
        ...(keyInBody ? {} : { "Idempotency-Key": key }),
      },
      body: JSON.stringify(keyInBody ? { ...body, idempotency_key: key } : body),
    }),
    dependencies,
  );
  return { status: response.status, body: (await response.json()) as any };
}
function expectHttp(result: { status: number; body: any }, status: number, idOrCode: string) {
  assert.equal(result.status, status, JSON.stringify(result.body));
  if (status === 200) assert.deepEqual(result.body, { id: idOrCode });
  else assert.equal(result.body.error.code, idOrCode);
}

/** Every column of this tenant's messages, events and attachments, straight from SQLite. */
function snapshot() {
  const all = (query: string) => local.sqlite.query(query).all(orgId) as any[];
  return {
    rows: all("SELECT m.* FROM messages m WHERE m.org_id = ? ORDER BY m.id"),
    events: all(
      "SELECT e.* FROM events e JOIN messages m ON m.id = e.message_id WHERE m.org_id = ? ORDER BY e.sequence",
    ),
    attachments: all(
      "SELECT a.* FROM message_attachments a JOIN messages m ON m.id = a.message_id WHERE m.org_id = ? ORDER BY a.message_id, a.position",
    ),
  };
}

let base: Date;
const at = (offset: number) => new Date(base.getTime() + offset);
const withSchedule = (offset: number) => ({ ...payload, scheduled_at: at(offset).toISOString() });
async function seedLegacy(
  body: any,
  { createdAt = base, key = `legacy-${randomUUID()}` }: { createdAt?: Date; key?: string } = {},
) {
  const id = randomUUID();
  const identity = legacyIdentity(body, createdAt);
  await db.insert(messages).values({
    id,
    orgId,
    apiKeyId: principals[0].apiKeyId,
    from: body.from,
    to: typeof body.to === "string" ? [body.to] : body.to,
    cc: body.cc ?? [],
    bcc: body.bcc ?? [],
    replyTo: body.reply_to ?? [],
    headers: body.headers ?? {},
    subject: body.subject,
    html: body.html ?? null,
    textBody: body.text ?? null,
    tags: body.tags ?? [],
    environment: "test",
    deliveryMode: "test-sink",
    outboundProvider: "test-sink",
    idempotencyKey: key,
    ...identity,
    nextAttemptAt: identity.scheduledAt ?? createdAt,
    createdAt,
    updatedAt: createdAt,
  });
  await db.insert(events).values([
    { messageId: id, type: "queued", data: {}, createdAt },
    ...(identity.scheduledAt
      ? [{ messageId: id, type: "scheduled" as const, data: { scheduled_at: identity.scheduledAt.toISOString() }, createdAt }]
      : []),
  ]);
  for (const [position, attachment] of ((body.attachments ?? []) as any[]).entries()) {
    const bytes = Buffer.from(attachment.content, "base64");
    await db.insert(messageAttachments).values({
      messageId: id,
      position,
      filename: attachment.filename,
      contentType: attachment.content_type,
      contentId: attachment.content_id ?? null,
      byteSize: bytes.length,
      contentSha256: sha256(bytes),
      storageKey: `legacy-test/${id}/${position}`,
      createdAt,
    });
  }
  return { id, key, ...identity };
}

/**
 * D1 has no uncommitted rows to wait on. Reproduce the race instead: the
 * retry's replay lookup finds nothing, then the legacy row commits just
 * before the retry's batch, whose insert must fail on the unique index and
 * recover through the same legacy/cutoff replay rules.
 */
async function raceLegacy(original: any, retry: any, status: number, options: { createdAt?: Date } = {}) {
  let seeded: Awaited<ReturnType<typeof seedLegacy>> | undefined;
  let before: ReturnType<typeof snapshot> | undefined;
  const key = `legacy-${randomUUID()}`;
  const race = interleaveBeforeNextBatch(local, async () => {
    seeded = await seedLegacy(original, { ...options, key });
    before = snapshot();
  });
  try {
    const result = await send(retry, key);
    assert.ok(race.fired(), "the retry did not reach its insert batch");
    expectHttp(result, status, status === 200 ? seeded!.id : "idempotency_conflict");
    assert.deepEqual(snapshot(), before, "Race recovery changed the legacy row/events or queued a duplicate");
  } finally {
    race.restore();
  }
}

beforeAll(async () => {
  local = installTestDatabase();
  db = local.db;
  base = new Date();
  setSystemTime(base);
  process.env[cutoffVariable] = at(1_000).toISOString();
  await db.insert(orgs).values({ id: orgId, name: "Legacy idempotency regression", testRateLimitPerMinute: 100_000 });
  await db.insert(users).values({ id: userId, email: `${randomUUID()}@example.com`, name: "Legacy operator", timezone: "UTC" });
  await db.insert(orgMembers).values({ orgId, userId, role: "admin" });
  await db.insert(apiKeys).values(credentials.map((credential, index) => ({
    id: principals[index].apiKeyId,
    orgId,
    createdByUserId: userId,
    environment: "test",
    name: `Legacy test key ${index}`,
    keyHash: credential.keyHash,
    keyId: credential.keyId,
  })));
});

afterEach(() => {
  setSystemTime(base);
});

afterAll(() => {
  setSystemTime();
  if (previousCutoff === undefined) delete process.env[cutoffVariable];
  else process.env[cutoffVariable] = previousCutoff;
  local.close();
});

test("real v1 omitted, near, past, and future hashes replay through queue and HTTP without any mutations", async () => {
  for (const body of [payload, withSchedule(30_000), withSchedule(-30_000), withSchedule(3_600_000)]) {
    const seeded = await seedLegacy(body);
    assert.match(seeded.requestHash, /^[a-f0-9]{64}$/);
    assert.notEqual(seeded.requestHash, expectedV2Hash(body));
    const before = await snapshot();
    const queued = await queue(body, seeded.key);
    assert.equal(queued.id, seeded.id);
    assert.equal(queued.replayed, true);
    assert.equal(queued.createdAt.toISOString(), base.toISOString());
    expectHttp(await send(body, seeded.key, 0, true), 200, seeded.id);
    assert.deepEqual(await snapshot(), before);
  }
});

test("legacy null schedule equivalence ends at creation + 60 seconds and waiting cannot widen it", async () => {
  const seeded = await seedLegacy(withSchedule(30_000));
  const before = await snapshot();
  try {
    for (const elapsed of [0, 3_600_000]) {
      setSystemTime(at(elapsed));
      for (const body of [payload, withSchedule(-30_000), withSchedule(30_000), withSchedule(59_999), withSchedule(60_000)]) {
        expectHttp(await send(body, seeded.key), 200, seeded.id);
      }
      for (const offset of [60_001, 120_000]) {
        expectHttp(await send(withSchedule(offset), seeded.key), 409, "idempotency_conflict");
      }
    }
    assert.deepEqual(await snapshot(), before);
  } finally {
    setSystemTime(base);
  }
});

test("legacy future schedules require exact identity even after delivery time passes", async () => {
  const original = withSchedule(120_000);
  const seeded = await seedLegacy(original);
  const before = await snapshot();
  try {
    for (const elapsed of [0, 180_000]) {
      setSystemTime(at(elapsed));
      expectHttp(await send(original, seeded.key), 200, seeded.id);
      for (const changed of [payload, withSchedule(30_000), withSchedule(120_001)]) {
        expectHttp(await send(changed, seeded.key), 409, "idempotency_conflict");
      }
    }
    assert.deepEqual(await snapshot(), before);
  } finally {
    setSystemTime(base);
  }
});

test("every canonical field and attachment identity still conflicts for legacy replays", async () => {
  const attachment = {
    content: Buffer.from("original bytes").toString("base64"),
    filename: "original.txt",
    content_type: "text/plain",
    content_id: "original-cid",
  };
  const original = { ...withSchedule(30_000), attachments: [attachment] };
  const seeded = await seedLegacy(original);
  const before = await snapshot();
  expectHttp(await send(original, seeded.key), 200, seeded.id);
  const changes: any[] = [
    ["from", { from: "Other <other@example.com>" }],
    ["html", { html: "<p>Changed</p>" }],
    ["replyTo", { reply_to: ["other@example.com"] }],
    ["cc", { cc: ["other-copy@example.net"] }],
    ["bcc", { bcc: ["other-blind@example.net"] }],
    ["headers", { headers: { "X-Campaign": "changed" } }],
    ["scheduledAt", { scheduled_at: at(60_001).toISOString() }],
    ["subject", { subject: "Changed" }],
    ["tags.name", { tags: [{ name: "changed", value: "legacy" }] }],
    ["tags.value", { tags: [{ name: "campaign", value: "changed" }] }],
    ["text", { text: "Changed" }],
    ["to", { to: ["other-reader@example.net"] }],
    ["attachments removed", { attachments: [] }],
    ["attachments added", { attachments: [attachment, { ...attachment, filename: "second.txt" }] }],
    ...[
      ["contentId", { content_id: "changed-cid" }],
      ["contentSha256", { content: Buffer.from("different byte").toString("base64") }],
      ["size", { content: Buffer.from("more bytes than before").toString("base64") }],
      ["contentType", { content_type: "application/octet-stream" }],
      ["filename", { filename: "changed.txt" }],
    ].map(([name, change]: any) => [`attachments.${name}`, { attachments: [{ ...attachment, ...change }] }]),
  ];
  for (const [field, change] of changes) {
    const result = await send({ ...original, ...change }, seeded.key);
    assert.equal(result.status, 409, `${field}: ${JSON.stringify(result.body)}`);
    assert.equal(result.body.error.code, "idempotency_conflict", field);
    assert.deepEqual(await snapshot(), before, `${field} mutated stored data`);
  }
});

test("all new writes use v2 and omitted/near/past schedules conflict in every direction", async () => {
  const bodies: any[] = [payload, withSchedule(30_000), withSchedule(-30_000)];
  for (const [index, original] of bodies.entries()) {
    const key = `strict-${randomUUID()}`;
    const queued = await queue(original, key);
    assert.equal(queued.replayed, false);
    const [stored] = await db.select().from(messages).where(eq(messages.id, queued.id));
    assert.equal(stored.requestHash, expectedV2Hash(original));
    assert.equal(stored.scheduledAt, null);
    const before = await snapshot();
    try {
      for (const elapsed of [0, 180_000]) {
        setSystemTime(at(elapsed));
        expectHttp(await send(original, key), 200, queued.id);
        for (const [otherIndex, changed] of bodies.entries()) {
          if (index !== otherIndex) expectHttp(await send(changed, key), 409, "idempotency_conflict");
        }
        if (original.scheduled_at) {
          const changed = { ...original, scheduled_at: new Date(new Date(original.scheduled_at).getTime() + 1).toISOString() };
          expectHttp(await send(changed, key), 409, "idempotency_conflict");
        }
      }
      assert.deepEqual(await snapshot(), before);
    } finally {
      setSystemTime(base);
    }
  }
});

test("missing or invalid cutoffs fail closed for fallback but allow exact legacy matches", async () => {
  const omitted = await seedLegacy(payload);
  const futureBody = withSchedule(120_000);
  const future = await seedLegacy(futureBody);
  const before = await snapshot();
  try {
    const eligibleCutoff = at(1_000).toISOString();
    for (const cutoff of [undefined, "", "not-a-date", eligibleCutoff.replace(/\.\d{3}Z$/, "Z"), eligibleCutoff.replace(/Z$/, "+00:00")]) {
      if (cutoff === undefined) delete process.env[cutoffVariable];
      else process.env[cutoffVariable] = cutoff;
      expectHttp(await send(payload, omitted.key), 200, omitted.id);
      expectHttp(await send(futureBody, future.key), 200, future.id);
      expectHttp(await send(withSchedule(30_000), omitted.key), 409, "idempotency_conflict");
      expectHttp(await send(withSchedule(-30_000), omitted.key), 409, "idempotency_conflict");
    }
    assert.deepEqual(await snapshot(), before);
  } finally {
    process.env[cutoffVariable] = at(1_000).toISOString();
  }
});

test("the cutoff excludes #72 unversioned unscheduled rows at and after its exact instant", async () => {
  process.env[cutoffVariable] = base.toISOString();
  try {
    for (const offset of [-1, 0, 1]) {
      const seeded = await seedLegacy(payload, { createdAt: at(offset) });
      const before = await snapshot();
      expectHttp(await send(payload, seeded.key), 200, seeded.id);
      for (const body of [withSchedule(30_000), withSchedule(-30_000)]) {
        expectHttp(await send(body, seeded.key), offset < 0 ? 200 : 409, offset < 0 ? seeded.id : "idempotency_conflict");
      }
      assert.deepEqual(await snapshot(), before);
    }
  } finally {
    process.env[cutoffVariable] = at(1_000).toISOString();
  }
});

test("legacy replay is API-key scoped and preserves suppression and creator authorization", async () => {
  const seeded = await seedLegacy(withSchedule(30_000));
  const otherBody = { ...payload, subject: "Independent key" };
  const other = await send(otherBody, seeded.key, 1);
  assert.equal(other.status, 200);
  assert.notEqual(other.body.id, seeded.id);
  expectHttp(await send(withSchedule(30_000), seeded.key), 200, seeded.id);
  expectHttp(await send(otherBody, seeded.key, 1), 200, other.body.id);
  const before = await snapshot();
  for (const email of [payload.to[0], payload.cc[0], payload.bcc[0]]) {
    const [suppression] = await db.insert(emailSuppressions).values({ orgId, email, reason: "manual" }).returning();
    try {
      expectHttp(await send(withSchedule(30_000), seeded.key), 422, "recipient_suppressed");
    } finally {
      await db.delete(emailSuppressions).where(eq(emailSuppressions.id, suppression.id));
    }
  }
  try {
    await db.update(orgMembers).set({ role: "member" }).where(and(eq(orgMembers.orgId, orgId), eq(orgMembers.userId, userId)));
    expectHttp(await send(withSchedule(30_000), seeded.key), 403, "forbidden");
    await db.delete(orgMembers).where(and(eq(orgMembers.orgId, orgId), eq(orgMembers.userId, userId)));
    expectHttp(await send(withSchedule(30_000), seeded.key), 403, "forbidden");
  } finally {
    await db.insert(orgMembers).values({ orgId, userId, role: "admin" }).onConflictDoUpdate({ target: [orgMembers.orgId, orgMembers.userId], set: { role: "admin" } });
  }
  expectHttp(await send(withSchedule(30_000), seeded.key), 200, seeded.id);
  assert.deepEqual(await snapshot(), before);
});

test("legacy TTL expires according to the app clock without renewing it on replay", async () => {
  const seeded = await seedLegacy(payload);
  await db.update(messages).set({ createdAt: new Date(Date.now() - 24 * 3_600_000 + 60_000) }).where(eq(messages.id, seeded.id));
  const active = await snapshot();
  expectHttp(await send(payload, seeded.key), 200, seeded.id);
  assert.deepEqual(await snapshot(), active);
  // Set exactly 24h old at the (frozen) app clock: the key has just expired.
  await db.update(messages).set({ createdAt: new Date(Date.now() - 24 * 3_600_000) }).where(eq(messages.id, seeded.id));
  const beforeExpiry = await snapshot();
  const changed = { ...payload, subject: "Reuse expired legacy key" };
  const replacement = await send(changed, seeded.key);
  assert.equal(replacement.status, 200);
  assert.notEqual(replacement.body.id, seeded.id);
  const afterExpiry = await snapshot();
  assert.deepEqual(afterExpiry.rows.find((row: any) => row.id === seeded.id), {
    ...beforeExpiry.rows.find((row: any) => row.id === seeded.id),
    idempotency_key: null,
    request_hash: null,
  });
  assert.deepEqual(afterExpiry.events.filter((event: any) => event.message_id === seeded.id), beforeExpiry.events.filter((event: any) => event.message_id === seeded.id));
  assert.equal(afterExpiry.rows.filter((row: any) => row.api_key_id === principals[0].apiKeyId && row.idempotency_key === seeded.key).length, 1);
  assert.equal(afterExpiry.rows.find((row: any) => row.id === replacement.body.id).request_hash, expectedV2Hash(changed));
  expectHttp(await send(changed, seeded.key), 200, replacement.body.id);
});

test("unique-violation recovery applies the same legacy and cutoff rules", async () => {
  for (const body of [payload, withSchedule(30_000), withSchedule(-30_000), withSchedule(120_000)]) {
    await raceLegacy(body, body, 200);
  }
  await raceLegacy(payload, withSchedule(60_000), 200);
  await raceLegacy(payload, withSchedule(60_001), 409);
  await raceLegacy(payload, { ...withSchedule(30_000), subject: "Conflicting race" }, 409);
  try {
    setSystemTime(at(180_000));
    await raceLegacy(payload, withSchedule(60_001), 409);
  } finally {
    setSystemTime(base);
  }
  try {
    delete process.env[cutoffVariable];
    await raceLegacy(payload, payload, 200);
    await raceLegacy(payload, withSchedule(30_000), 409);
    process.env[cutoffVariable] = "invalid";
    await raceLegacy(payload, withSchedule(-30_000), 409);
    process.env[cutoffVariable] = base.toISOString();
    await raceLegacy(payload, withSchedule(30_000), 409);
    await raceLegacy(payload, withSchedule(-30_000), 409, { createdAt: at(1) });
  } finally {
    process.env[cutoffVariable] = at(1_000).toISOString();
  }

  // Unique-violation recovery must enforce recipient suppressions consistently with direct replay.
  const suppressedKey = `legacy-suppressed-${randomUUID()}`;
  let suppressionId: string | undefined;
  const race = interleaveBeforeNextBatch(local, async () => {
    await seedLegacy(payload, { key: suppressedKey });
    const [suppression] = await db
      .insert(emailSuppressions)
      .values({ orgId, email: payload.to[0], reason: "manual" })
      .returning();
    suppressionId = suppression.id;
  });
  try {
    const result = await send(payload, suppressedKey);
    assert.ok(race.fired(), "the retry did not reach its insert batch");
    expectHttp(result, 422, "recipient_suppressed");
  } finally {
    race.restore();
    if (suppressionId) {
      await db.delete(emailSuppressions).where(eq(emailSuppressions.id, suppressionId));
    }
  }
});
