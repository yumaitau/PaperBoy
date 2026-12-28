import { afterEach, beforeEach, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { and, eq, inArray } from "drizzle-orm";
import {
  installTestDatabase,
  openLocalDatabase,
  type LocalDatabase,
} from "../src/db/local";
import { setDatabase } from "../src/db/index";
import {
  apiKeys,
  emailSuppressions,
  events,
  feedbackIngestions,
  messages,
  orgMembers,
  webhookDeliveries,
} from "../src/db/schema";
import { generateApiKey } from "../src/lib/api-key-crypto";
import { AuthorizationError } from "../src/lib/authorization";
import { ingestFeedbackReport } from "../src/lib/feedback";
import { configureWebhookEndpoint } from "../src/lib/webhooks";
import { interleaveBeforeNextBatch } from "./d1-test-helpers";
import { seedMember, seedOrg } from "./helpers/d1-seed";
import type { Database } from "../src/db/index";

const repositoryRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const fixture = (name: string) =>
  readFile(new URL(`fixtures/feedback/${name}.eml`, import.meta.url));
const messageRows = [
  {
    id: "11111111-1111-4111-8111-111111111111",
    to: ["Hard Bounce <hard-bounce@example.net>"],
  },
  {
    id: "22222222-2222-4222-8222-222222222222",
    to: ["soft-bounce@example.net"],
  },
  { id: "33333333-3333-4333-8333-333333333333", to: ["complaint@example.net"] },
];

let local: LocalDatabase;
beforeEach(() => {
  local = installTestDatabase();
});
afterEach(() => local.close());

async function seedFeedbackTenant(
  db: Database,
  keyHash?: string,
  keyId?: string,
) {
  const orgId = await seedOrg(db, "Feedback integration");
  const userId = await seedMember(db, [orgId]);
  const apiKeyId = crypto.randomUUID();
  await db.insert(apiKeys).values({
    createdByUserId: userId,
    environment: "test",
    id: apiKeyId,
    keyHash: keyHash ?? `hash-${crypto.randomUUID()}`,
    keyId: keyId ?? `key-${crypto.randomUUID()}`,
    name: "Feedback test key",
    orgId,
  });
  await db.insert(messages).values(
    messageRows.map((message) => ({
      apiKeyId,
      from: "sender@example.com",
      id: message.id,
      orgId,
      subject: "Feedback fixture",
      textBody: "Private body",
      to: message.to,
    })),
  );
  return { apiKeyId, orgId, userId };
}

/*
 * Ported from feedback-postgres.test.mjs. Postfix CLI ingestion now runs
 * against a local SQLite file; the CLI case is covered by its own test below.
 * The final queueEmail RECIPIENT_SUPPRESSED checks belong to the messages port
 * (still on db.transaction); the suppression rows they depend on are asserted
 * directly here.
 */
test("feedback ingestion records events, suppressions and webhooks idempotently", async () => {
  const { db } = local;
  const { orgId, userId } = await seedFeedbackTenant(db);
  await configureWebhookEndpoint({
    actorUserId: userId,
    encryptionKey: Buffer.alloc(32, 12),
    orgId,
    payload: { url: "https://hooks.example.com/feedback" },
  });

  const hardRaw = await fixture("hard-bounce");
  const first = await ingestFeedbackReport({
    actorUserId: userId,
    now: new Date("2026-08-24T02:20:00.000Z"),
    orgId,
    raw: hardRaw,
  });
  const hard = await ingestFeedbackReport({
    actorUserId: userId,
    now: new Date("2026-08-24T02:21:00.000Z"),
    orgId,
    raw: hardRaw,
  });
  const soft = await ingestFeedbackReport({
    actorUserId: userId,
    now: new Date("2026-08-24T02:22:00.000Z"),
    orgId,
    raw: await fixture("soft-bounce"),
  });
  const complaint = await ingestFeedbackReport({
    actorUserId: userId,
    now: new Date("2026-08-24T02:23:00.000Z"),
    orgId,
    raw: await fixture("complaint"),
  });

  expect(first[0].classification).toBe("hard_bounce");
  expect(first[0].suppressed).toBe(true);
  expect(first[0].replayed).toBe(false);
  expect(hard[0].classification).toBe("hard_bounce");
  expect(hard[0].suppressed).toBe(true);
  expect(hard[0].eventId).toBe(first[0].eventId);
  expect(hard[0].replayed).toBe(true);
  expect(hard[0].createdAt).toEqual(new Date("2026-08-24T02:20:00.000Z"));
  expect(soft[0].classification).toBe("soft_bounce");
  expect(soft[0].suppressed).toBe(false);
  expect(complaint[0].classification).toBe("complaint");
  expect(complaint[0].suppressed).toBe(true);

  const suppressions = await db
    .select({
      email: emailSuppressions.email,
      reason: emailSuppressions.reason,
    })
    .from(emailSuppressions)
    .where(eq(emailSuppressions.orgId, orgId));
  expect(suppressions.sort((a, b) => a.email.localeCompare(b.email))).toEqual([
    { email: "complaint@example.net", reason: "complained" },
    { email: "hard-bounce@example.net", reason: "bounced" },
  ]);

  const storedEvents = await db
    .select({ data: events.data, type: events.type })
    .from(events)
    .where(
      inArray(
        events.messageId,
        messageRows.map((message) => message.id),
      ),
    );
  expect(
    storedEvents.map((event) => [event.type, event.data.classification]).sort(),
  ).toEqual([
    ["bounced", "hard_bounce"],
    ["bounced", "soft_bounce"],
    ["complained", "complaint"],
  ]);
  expect(
    await db
      .select()
      .from(feedbackIngestions)
      .where(eq(feedbackIngestions.orgId, orgId)),
  ).toHaveLength(3);
  const deliveries = await db
    .select()
    .from(webhookDeliveries)
    .where(eq(webhookDeliveries.orgId, orgId));
  expect(deliveries).toHaveLength(3);
  expect(
    deliveries.some((delivery) =>
      delivery.body.includes("hard-bounce@example.net"),
    ),
  ).toBe(false);
  expect(
    deliveries.map((delivery) => JSON.parse(delivery.body).type).sort(),
  ).toEqual(["email.bounced", "email.bounced", "email.complained"]);
});

test("concurrent ingestion of the same report records it once", async () => {
  const { db } = local;
  const { orgId, userId } = await seedFeedbackTenant(db);
  const raw = await fixture("hard-bounce");
  const results = await Promise.all(
    [0, 1, 2].map(() =>
      ingestFeedbackReport({ actorUserId: userId, orgId, raw }),
    ),
  );
  expect(new Set(results.map((result) => result[0].eventId)).size).toBe(1);
  expect(results.filter((result) => !result[0].replayed)).toHaveLength(1);
  expect(await db.select().from(feedbackIngestions)).toHaveLength(1);
  expect(await db.select().from(events)).toHaveLength(1);
});

test("the Postfix pipe CLI ingests into a local SQLite database", async () => {
  const directory = await mkdtemp(join(tmpdir(), "paperboy-feedback-cli-"));
  const databasePath = join(directory, "paperboy.sqlite");
  const keyFile = join(directory, "api-key");
  try {
    const migrate = spawn(
      process.execPath,
      ["src/migrate.ts", "--local", databasePath],
      {
        cwd: repositoryRoot,
        stdio: ["ignore", "ignore", "pipe"],
      },
    );
    const [migrated] = await once(migrate, "close");
    expect(migrated).toBe(0);

    const generatedKey = generateApiKey("test");
    await writeFile(keyFile, `${generatedKey.rawKey}\n`, { mode: 0o600 });
    const file = openLocalDatabase(databasePath);
    setDatabase(file.db);
    try {
      await seedFeedbackTenant(
        file.db,
        generatedKey.keyHash,
        generatedKey.keyId,
      );
    } finally {
      setDatabase(local.db);
      file.close();
    }

    const environment: NodeJS.ProcessEnv = {
      ...process.env,
      PAPERBOY_FEEDBACK_API_KEY_FILE: keyFile,
      PAPERBOY_LOCAL_DATABASE_PATH: databasePath,
    };
    delete environment.PAPERBOY_FEEDBACK_API_KEY;
    const child = spawn(process.execPath, ["src/feedback-ingest.ts"], {
      cwd: repositoryRoot,
      env: environment,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout.on("data", (chunk) => stdout.push(chunk));
    child.stderr.on("data", (chunk) => stderr.push(chunk));
    child.stdin.end(await fixture("hard-bounce"));
    const [code] = await once(child, "close");
    expect(Buffer.concat(stderr).toString("utf8")).toBe("");
    expect(code).toBe(0);
    const cli = JSON.parse(Buffer.concat(stdout).toString("utf8"));
    expect(cli.protocol_time_zone).toBe("UTC");
    expect(cli.data[0].classification).toBe("hard_bounce");
    expect(cli.data[0].suppressed).toBe(true);
    expect(cli.data[0].replayed).toBe(false);
  } finally {
    await rm(directory, { force: true, recursive: true });
  }
}, 90_000);

test("ingestFeedbackReport fails closed on concurrent actor demotion before write batch", async () => {
  const { db } = local;
  const { orgId, userId } = await seedFeedbackTenant(db);
  await configureWebhookEndpoint({
    actorUserId: userId,
    encryptionKey: Buffer.alloc(32, 12),
    orgId,
    payload: { url: "https://hooks.example.com/feedback-race" },
  });

  const raw = await fixture("hard-bounce");
  const race = interleaveBeforeNextBatch(local, async () => {
    await db
      .update(orgMembers)
      .set({ role: "member" })
      .where(and(eq(orgMembers.orgId, orgId), eq(orgMembers.userId, userId)));
  });
  try {
    await expect(
      ingestFeedbackReport({
        actorUserId: userId,
        now: new Date("2026-08-24T02:20:00.000Z"),
        orgId,
        raw,
      }),
    ).rejects.toBeInstanceOf(AuthorizationError);
  } finally {
    race.restore();
  }
  expect(race.fired()).toBe(true);
  expect(await db.select().from(events)).toHaveLength(0);
  expect(await db.select().from(emailSuppressions)).toHaveLength(0);
  expect(await db.select().from(feedbackIngestions)).toHaveLength(0);
  expect(await db.select().from(webhookDeliveries)).toHaveLength(0);
});

test("a bounce counts however its report is written", async () => {
  const report = String(await fixture("hard-bounce"));
  const mailed = "hard-bounce@example.net";
  const final = `Final-Recipient: rfc822; ${mailed}`;
  for (const [what, raw] of Object.entries({
    "a comment after the status": report.replace("Status: 5.1.1", "Status: 5.1.1 (user unknown)"),
    "forwarded to another mailbox": report.replace(final, `Final-Recipient: rfc822; box7@internal.example\nOriginal-Recipient: rfc822;${mailed}`),
    "original address rewritten": report.replace(final, `${final}\nOriginal-Recipient: rfc822; someone@else.example`),
  })) {
    expect(raw, what).not.toBe(report);
    const { orgId, userId } = await seedFeedbackTenant(local.db);
    const [outcome] = await ingestFeedbackReport({ actorUserId: userId, orgId, raw: Buffer.from(raw) });
    expect(outcome, what).toMatchObject({ classification: "hard_bounce", suppressed: true });
    const suppressed = await local.db
      .select({ email: emailSuppressions.email })
      .from(emailSuppressions)
      .where(eq(emailSuppressions.orgId, orgId));
    expect(suppressed, what).toEqual([{ email: mailed }]);
    await local.db.delete(messages);
  }
});

test("two people whose mail ends in one mailbox both bounced", async () => {
  const report = String(await fixture("hard-bounce"));
  const [ann, bob] = ["hard-bounce@example.net", "bob@example.net"];
  const block = `Final-Recipient: rfc822; ${ann}`;
  const start = report.indexOf(block);
  const end = report.indexOf("\n\n", start);
  const failure = report.slice(start, end);
  const to = (original: string) =>
    failure.replace(block, `Final-Recipient: rfc822; ${bob}\nOriginal-Recipient: rfc822; ${original}`);
  const raw = `${report.slice(0, start)}${to(ann)}\n\n${to(bob)}${report.slice(end)}`;
  const { orgId, userId } = await seedFeedbackTenant(local.db);
  await local.db.update(messages).set({ to: [ann, bob] });
  await ingestFeedbackReport({ actorUserId: userId, orgId, raw: Buffer.from(raw) });
  const suppressed = await local.db.select({ email: emailSuppressions.email }).from(emailSuppressions);
  expect(suppressed.map(({ email }) => email).toSorted()).toEqual([bob, ann]);
});
