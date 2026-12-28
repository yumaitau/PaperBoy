/**
 * Takes the database back to a moment before mail went out and people opted out,
 * as docs/restoring.md describes, then lets the cron and the queue run on.
 */
import { afterAll, beforeAll, expect, setSystemTime, test } from "bun:test";
import { Database as SqliteDatabase } from "bun:sqlite";
import { eq, inArray, isNull } from "drizzle-orm";
import { afterBatch, beforeSql } from "../scripts/restore.mjs";
import { createDatabase, setDatabase } from "../src/db/index";
import { applyLocalMigrations } from "../src/db/local";
import {
  apiKeys,
  broadcastRecipients,
  broadcasts,
  contacts,
  emailSuppressions,
  messages,
  orgInvites,
  orgMembers,
  orgs,
  sessions,
  webhookEndpoints,
} from "../src/db/schema";
import { createSqliteD1Binding } from "../src/db/sqlite-d1";
import { createAudience, importContacts } from "../src/lib/audiences";
import { createBroadcast, deleteBroadcast, pauseBroadcast, resumeBroadcast, sendBroadcast } from "../src/lib/broadcasts";
import { setJobQueueProducer, type JobMessage } from "../src/lib/job-queue";
import { cancelEmail } from "../src/lib/message-lifecycle";
import { queueEmail } from "../src/lib/messages";
import { createSuppression } from "../src/lib/suppressions";
import { createTemplate, publishTemplate } from "../src/lib/templates";
import { unsubscribe } from "../src/lib/unsubscribe";
import { createUnsubscribeToken } from "../src/lib/unsubscribe-core";
import type { CloudflareEmailBuilder } from "../src/lib/workers-runtime";
import { reconcile, runJob } from "../worker/jobs";
import { seedMember, seedOrg, seedVerifiedDomain } from "./helpers/d1-seed";

const MINUTE = 60_000;
const START = Date.parse("2026-12-01T00:00:00Z");
const DOMAIN = "news.example.com";
const environment = {
  PAPERBOY_CLOUDFLARE_EMAIL_SENDER_DOMAINS: DOMAIN,
  PAPERBOY_PUBLIC_URL: "https://paperboy.example.com",
  PAPERBOY_UNSUBSCRIBE_SIGNING_KEY: Buffer.alloc(32, 7).toString("base64"),
};
const original = Object.keys(environment).map((name) => [name, process.env[name]] as const);
const worker = globalThis as { __PAPERBOY_ENV__?: unknown };
beforeAll(() => void Object.assign(process.env, environment));
afterAll(() => {
  setJobQueueProducer(null);
  for (const [name, value] of original) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  delete worker.__PAPERBOY_ENV__;
  setSystemTime();
});

type D1Statement = { all(): Promise<{ results: unknown[] }>; bind(...values: unknown[]): D1Statement };
type D1 = { batch(statements: D1Statement[]): Promise<{ results: unknown[] }[]>; prepare(sql: string): D1Statement };

async function scenario(options: { careful: boolean }) {
  setSystemTime(new Date(START));
  let sqlite = new SqliteDatabase(":memory:", { strict: true });
  let d1!: D1;
  let db!: ReturnType<typeof createDatabase>;
  const open = (next: SqliteDatabase) => {
    sqlite = next;
    sqlite.exec("pragma foreign_keys = on");
    d1 = createSqliteD1Binding(sqlite) as unknown as D1;
    db = createDatabase(d1 as never);
    setDatabase(db);
  };
  open(sqlite);
  applyLocalMigrations(sqlite);

  const mailed: string[] = [];
  worker.__PAPERBOY_ENV__ = {
    EMAIL: {
      send: async ({ subject, to }: CloudflareEmailBuilder) => {
        mailed.push(`${subject}: ${String(to[0])}`);
        return { messageId: `accepted-${mailed.length}` };
      },
    },
  };
  const queue: { at: number; body: JobMessage }[] = [];
  setJobQueueProducer({
    send: async (body, sent) =>
      void queue.push({ at: Date.now() + (sent?.delaySeconds ?? 0) * 1_000, body }),
  });
  /** What the queue and the cron do in this many minutes. */
  const run = async (minutes: number) => {
    for (let minute = 0; minute < minutes; minute += 1) {
      setSystemTime(new Date(Date.now() + MINUTE));
      await reconcile();
      for (;;) {
        const next = queue.findIndex(({ at }) => at <= Date.now());
        if (next < 0) break;
        const [job] = queue.splice(next, 1);
        await runJob(job.body);
      }
    }
  };

  const orgId = await seedOrg(db);
  const actorUserId = await seedMember(db, [orgId], undefined, "owner");
  const removedUserId = await seedMember(db, [orgId], undefined, "admin");
  await seedVerifiedDomain(db, orgId, DOMAIN);
  await db.update(orgs).set({ outboundProvider: "cloudflare-email" }).where(eq(orgs.id, orgId));
  const actor = { actorUserId, orgId };
  const principal = { ...actor, apiKeyId: null, environment: "live" as const, scopes: null };
  const audience = await createAudience({ ...actor, payload: { name: "Readers" } });
  await importContacts({
    ...actor,
    audienceId: audience.id,
    csv: "email\nann@example.net\nbob@example.net\ncat@example.net",
    orgId,
  });
  const template = await createTemplate({ ...actor, payload: { name: "News", subject: "News", text: "News" } });
  await publishTemplate({ ...actor, templateId: template.id });
  const later = new Date(START + 180 * MINUTE).toISOString();
  const broadcast = async (subject: string, scheduledFor?: string) => {
    const own = await createTemplate({ ...actor, payload: { name: subject, subject, text: subject } });
    await publishTemplate({ ...actor, templateId: own.id });
    return createBroadcast({
      payload: {
        audience_id: audience.id,
        from: `news@${DOMAIN}`,
        name: subject,
        ...(scheduledFor && { scheduled_for: scheduledFor }),
        template_id: own.id,
      },
      principal,
    });
  };
  const email = (subject: string, scheduledAt?: string) =>
    queueEmail({
      payload: {
        from: `shop@${DOMAIN}`,
        ...(scheduledAt && { scheduled_at: scheduledAt }),
        subject,
        text: subject,
        to: "dan@example.net",
      },
      principal,
    });
  const key = async (name: string, owner = orgId) => {
    const [row] = await db
      .insert(apiKeys)
      .values({ keyHash: name.padEnd(64, "0"), keyId: name, name, orgId: owner })
      .returning();
    return row.id;
  };

  // Before the moment to go back to.
  await broadcast("Untouched later", later);
  const sentEarly = await broadcast("Sent early", later);
  const [resumed, paused] = [await broadcast("Resumed"), await broadcast("Still paused")];
  await pauseBroadcast({ ...actor, broadcastId: resumed.id });
  await pauseBroadcast({ ...actor, broadcastId: paused.id });
  const removed = await broadcast("Deleted later", later);
  await email("Later", later);
  const withdrawn = await email("Withdrawn", later);
  const [revokedKey, deletedKey] = [await key("revoked"), await key("deleted")];
  await key("live");
  // Deleted by mistake later, which is why this restore is needed.
  const deletedOrgId = await seedOrg(db);
  await key("of the deleted organisation", deletedOrgId);
  const [invite] = await db
    .insert(orgInvites)
    .values({ email: "eve@example.net", orgId, tokenHash: "a".repeat(64) })
    .returning();
  const [hook] = await db
    .insert(webhookEndpoints)
    .values({ encryptedSecret: "s".repeat(32), orgId, url: "https://hooks.example.com/old" })
    .returning();
  await db.insert(sessions).values({
    expiresAt: new Date(START + 30 * 24 * 60 * MINUTE),
    id: "session",
    token: "token",
    userId: actorUserId,
  });
  await broadcast("Going out");
  await email("Order 1");
  await email("Order 2");
  // The provider asked to be left alone for a while.
  const throttled = await email("Throttled");
  sqlite.exec(`update messages set next_attempt_at = ${START + 60 * MINUTE} where id = '${throttled.id}'`);
  setSystemTime(new Date(START + 1_000));
  const moment = new Date().toISOString();
  const snapshot = sqlite.serialize();

  // After it.
  setSystemTime(new Date(START + 2_000));
  await sendBroadcast({ ...actor, broadcastId: sentEarly.id, payload: undefined });
  await resumeBroadcast({ ...actor, broadcastId: resumed.id });
  await cancelEmail({ messageId: withdrawn.id, principal: { ...principal, apiKeyId: "" } });
  await deleteBroadcast({ ...actor, broadcastId: removed.id });
  await run(10);
  const [ann] = await db.select().from(contacts).where(eq(contacts.email, "ann@example.net"));
  await unsubscribe({ token: createUnsubscribeToken({ contactId: ann.id, email: ann.email, orgId }) });
  // Marked by an app, which is recorded with the contact only.
  await db.update(contacts).set({ unsubscribedAt: new Date() }).where(eq(contacts.email, "bob@example.net"));
  await db.update(apiKeys).set({ revokedAt: new Date() }).where(eq(apiKeys.id, revokedKey));
  await db.delete(apiKeys).where(eq(apiKeys.id, deletedKey));
  await db.update(orgInvites).set({ revokedAt: new Date() }).where(eq(orgInvites.id, invite.id));
  await db.update(webhookEndpoints).set({ enabled: false }).where(eq(webhookEndpoints.id, hook.id));
  await db.delete(orgMembers).where(eq(orgMembers.userId, removedUserId));
  await db.delete(orgs).where(eq(orgs.id, deletedOrgId));
  // Its record is gone as well, so nothing says any more that it was sent.
  await db.delete(messages).where(eq(messages.subject, "Order 2"));
  await createSuppression({ ...actor, payload: { email: "fay@example.net", reason: "bounced" } });
  const sentBefore = [...mailed];
  // Accepted while the queue is paused, or for later: nothing has sent these.
  await email("Too late");
  await broadcast("Planned too late", later);

  // The queue is paused here, and the four steps of the guide follow.
  const output = await d1.batch(
    beforeSql(moment).split(";\n").map((sql: string) => d1.prepare(sql)),
  );
  open(SqliteDatabase.deserialize(snapshot, { strict: true } as never));
  let report: unknown[] = [];
  if (options.careful) {
    const batch = afterBatch(JSON.parse(JSON.stringify(output)));
    const results = await d1.batch(batch.map(({ params, sql }) => d1.prepare(sql).bind(...params)));
    report = results.flatMap(({ results: rows }) => rows);
  }
  await run(240);
  return { db: () => db, mailed, report, sentBefore };
}

const repeated = (mailed: string[]) =>
  [...new Set(mailed.filter((entry, index) => mailed.indexOf(entry) !== index))].toSorted();

test("restoring by itself sends mail again, also to people who left", async () => {
  const { mailed, sentBefore } = await scenario({ careful: false });
  expect(repeated(mailed)).toContain("Going out: bob@example.net");
  expect(repeated(mailed)).toContain("Order 1: dan@example.net");
  expect(mailed.slice(sentBefore.length)).toContain("Untouched later: ann@example.net");
});

test("following the guide sends nothing twice and forgets no opt-out", async () => {
  const { db, mailed, report, sentBefore } = await scenario({ careful: true });
  expect(repeated(mailed)).toEqual([]);
  // What was still to come does come, but not to the two who left: one with the
  // link in an email, one marked by an app.
  expect(mailed.slice(sentBefore.length).toSorted()).toEqual([
    "Later: dan@example.net",
    "Throttled: dan@example.net",
    "Untouched later: cat@example.net",
  ]);
  const statuses = await db().select({ name: broadcasts.name, status: broadcasts.status }).from(broadcasts);
  expect(Object.fromEntries(statuses.map(({ name, status }) => [name, status]))).toEqual({
    "Deleted later": "cancelled",
    "Going out": "cancelled",
    Resumed: "cancelled",
    "Sent early": "cancelled",
    "Still paused": "paused",
    "Untouched later": "completed",
  });
  const open = await db()
    .select({ name: broadcasts.name })
    .from(broadcastRecipients)
    .innerJoin(broadcasts, eq(broadcasts.id, broadcastRecipients.broadcastId))
    .where(inArray(broadcastRecipients.status, ["pending", "processing"]));
  expect(new Set(open.map(({ name }) => name))).toEqual(new Set(["Still paused"]));
  const suppressed = await db().select().from(emailSuppressions);
  expect(suppressed.map(({ email, reason }) => [email, reason]).toSorted()).toEqual([
    ["ann@example.net", "unsubscribed"],
    ["fay@example.net", "bounced"],
  ]);
  const failed = await db().select().from(messages).where(eq(messages.status, "failed"));
  expect(failed.map(({ lastErrorCode, subject }) => [subject, lastErrorCode]).toSorted()).toEqual([
    ["Order 1", "database_restored"],
    ["Order 2", "database_restored"],
    ["Withdrawn", "database_restored"],
  ]);

  const keys = await db().select().from(apiKeys).where(isNull(apiKeys.revokedAt));
  expect(keys.map(({ name }) => name).toSorted()).toEqual(["live", "of the deleted organisation"]);
  expect(await db().select().from(orgInvites).where(isNull(orgInvites.revokedAt))).toEqual([]);
  expect(await db().select().from(sessions)).toEqual([]);
  expect(report).toHaveLength(11);
  expect(report).toEqual(expect.arrayContaining([
    { look_at: "emails not sent again", what: 3 },
    { look_at: "email lost", what: "dan@example.net: Too late" },
    { look_at: "broadcast lost", what: "Planned too late" },
    ...["Sent early", "Resumed", "Going out", "Deleted later"].map((what) => ({ look_at: "cancelled broadcast", what })),
    { look_at: "revoked API key", what: "revoked" },
    { look_at: "revoked API key", what: "deleted" },
    { look_at: "member again", what: expect.stringMatching(/@example.com in Test org$/) },
    { look_at: "webhook again", what: "https://hooks.example.com/old" },
  ]));
});

test("a saved file that is not complete is refused", () => {
  const end = { count: 2, kind: "end" };
  const row = { id: crypto.randomUUID(), kind: "key" };
  expect(() => afterBatch([{ results: [row] }, { results: [end] }])).toThrow("1 of 2 rows");
  expect(() => afterBatch([{ results: [row, row] }])).toThrow("2 of ? rows");
  expect(afterBatch({ result: [{ results: [row, row] }, { results: [end] }] }).length).toBeGreaterThan(5);
  for (const time of ["yesterday", "2026-12-27T01:30:00", "2999-01-01T00:00:00Z", undefined]) {
    expect(() => beforeSql(time)).toThrow();
  }
});

test("a long list of waiting email fits in what D1 takes", async () => {
  const sqlite = new SqliteDatabase(":memory:", { strict: true });
  applyLocalMigrations(sqlite);
  const d1 = createSqliteD1Binding(sqlite) as unknown as D1;
  const rows = Array.from({ length: 120_000 }, () => ({ id: crypto.randomUUID(), kind: "waiting" }));
  const batch = afterBatch([...rows, { count: rows.length, kind: "end" }]);
  expect(batch.filter(({ params }) => params[0]?.length > 1_000_000)).toHaveLength(2);
  await d1.batch(batch.map(({ params, sql }) => d1.prepare(sql).bind(...params)));
  sqlite.close();
});
