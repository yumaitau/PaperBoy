/**
 * Runs pairs of steps that overlap: the second starts and ends just before some
 * database call of the first. Then the queue and the cron finish what is left, and
 * what must hold after any history is checked.
 */
import { afterAll, beforeAll, expect, setSystemTime, test } from "bun:test";
import { Database as SqliteDatabase } from "bun:sqlite";
import { eq } from "drizzle-orm";
import { createDatabase, setDatabase } from "../src/db/index";
import { applyLocalMigrations } from "../src/db/local";
import { contacts, orgs } from "../src/db/schema";
import { createApiKey, revokeApiKey } from "../src/lib/api-keys";
import { createAudience, deleteAudience, deleteContact, importContacts } from "../src/lib/audiences";
import { resendFailedBroadcastEmails } from "../src/lib/broadcast-resend";
import {
  cancelBroadcast,
  createBroadcast,
  pauseBroadcast,
  resumeBroadcast,
  sendBroadcast,
  updateScheduledBroadcast,
  deleteBroadcast,
  processBroadcastJob,
  takeOverBroadcast,
} from "../src/lib/broadcasts";
import { setJobQueueProducer, type JobMessage } from "../src/lib/job-queue";
import { cancelEmail, rescheduleEmail, retryEmail } from "../src/lib/message-lifecycle";
import { queueEmail } from "../src/lib/messages";
import { updateTopLevelContact } from "../src/lib/segments";
import { createSuppression } from "../src/lib/suppressions";
import { createTemplate, publishTemplate } from "../src/lib/templates";
import { unsubscribe } from "../src/lib/unsubscribe";
import { createUnsubscribeToken } from "../src/lib/unsubscribe-core";
import { cancelEmailsOfRevokedKey } from "../src/lib/waiting-emails";
import type { CloudflareEmailBuilder } from "../src/lib/workers-runtime";
import { reconcile, runJob } from "../worker/jobs";
import { seedMember, seedOrg, seedVerifiedDomain } from "./helpers/d1-seed";
import { everyOverlap, runOverlapping, watchedBinding } from "./support/overlap";

const MINUTE = 60_000;
const START = Date.parse("2026-12-01T00:00:00Z");
const DOMAIN = "news.example.com";
const environment = {
  PAPERBOY_CLOUDFLARE_EMAIL_SENDER_DOMAINS: DOMAIN,
  PAPERBOY_PUBLIC_URL: "https://paperboy.example.com",
  PAPERBOY_UNSUBSCRIBE_SIGNING_KEY: Buffer.alloc(32, 7).toString("base64"),
};
const original = Object.keys(environment).map((name) => [name, process.env[name]] as const);
const originalError = console.error;
const worker = globalThis as { __PAPERBOY_ENV__?: unknown };

let sqlite: SqliteDatabase;
let mailed: { subject: string; to: string }[] = [];
let queue: { at: number; body: JobMessage; retries: number }[] = [];
function open(next: SqliteDatabase) {
  sqlite = next;
  sqlite.exec("pragma foreign_keys = on");
  const db = createDatabase(watchedBinding(sqlite) as never);
  setDatabase(db);
  return db;
}

let world: Awaited<ReturnType<typeof buildWorld>>;
async function buildWorld() {
  setSystemTime(new Date(START));
  const empty = new SqliteDatabase(":memory:", { strict: true });
  applyLocalMigrations(empty);
  const db = open(empty);
  const orgId = await seedOrg(db);
  const actorUserId = await seedMember(db, [orgId], undefined, "owner");
  await seedVerifiedDomain(db, orgId, DOMAIN);
  await db.update(orgs).set({ outboundProvider: "cloudflare-email" }).where(eq(orgs.id, orgId));
  const actor = { actorUserId, orgId };
  const principal = { ...actor, apiKeyId: "", environment: "live" as const, scopes: null };
  const audience = await createAudience({ ...actor, payload: { name: "Readers" } });
  await importContacts({
    ...actor,
    audienceId: audience.id,
    csv: "email\nann@example.net\nbob@example.net\ncat@example.net",
  });
  const later = new Date(START + 30 * MINUTE).toISOString();
  const template = async (subject: string) => {
    const { id } = await createTemplate({ ...actor, payload: { name: subject, subject, text: subject } });
    await publishTemplate({ ...actor, templateId: id });
    return id;
  };
  const broadcast = async (subject: string, scheduledFor?: string) => {
    const { id } = await createBroadcast({
      payload: {
        audience_id: audience.id,
        from: `news@${DOMAIN}`,
        name: subject,
        ...(scheduledFor && { scheduled_for: scheduledFor }),
        template_id: await template(subject),
      },
      principal: { ...principal, apiKeyId: null },
    });
    return id;
  };
  const email = async (subject: string, scheduledAt?: string) =>
    (
      await queueEmail({
        payload: {
          from: `shop@${DOMAIN}`,
          ...(scheduledAt && { scheduled_at: scheduledAt }),
          subject,
          text: subject,
          to: "dan@example.net",
        },
        principal: { ...principal, apiKeyId: null },
      })
    ).id;
  const ids = {
    due: await email("Due"),
    ended: await broadcast("Ended"),
    failed: await email("Failed"),
    keyed: await email("Keyed", later),
    later: await email("Later", later),
    orphan: await broadcast("Orphan", later),
    paused: await broadcast("Paused"),
    planned: await broadcast("Planned", later),
    running: await broadcast("Running"),
  };
  await pauseBroadcast({ ...actor, broadcastId: ids.paused });
  sqlite.exec(
    `update messages set status = 'failed', failed_at = ${START}, failure_reason = 'No', attempt_count = 1 where id = '${ids.failed}'`,
  );
  // An outage failed everything that this one had passed on.
  await processBroadcastJob({ broadcastId: ids.ended, orgId });
  sqlite.exec(
    `update messages set status = 'failed', failed_at = ${START}, failure_reason = 'Down', attempt_count = 5,
       last_error_code = 'cloudflare_email_unavailable' where subject = 'Ended'`,
  );
  // Whoever planned this one has left, and the key behind that email was stolen.
  sqlite.exec(`update broadcasts set created_by_user_id = null where id = '${ids.orphan}'`);
  const key = await createApiKey({ ...actor, environment: "live", name: "Stolen" });
  await revokeApiKey({ ...actor, apiKeyId: key.id });
  sqlite.exec(`update messages set api_key_id = '${key.id}' where id = '${ids.keyed}'`);
  const [ann] = await db.select().from(contacts).where(eq(contacts.email, "ann@example.net"));
  return {
    actor,
    annId: ann.id,
    audienceId: audience.id,
    ids,
    keyId: key.id,
    principal,
    templateId: await template("News"),
    snapshot: sqlite.serialize(),
    token: createUnsubscribeToken({ contactId: ann.id, email: ann.email, orgId }),
  };
}

const own = (subject: keyof (typeof world)["ids"]) => ({ ...world.actor, broadcastId: world.ids[subject] });
const mail = (subject: keyof (typeof world)["ids"]) => ({
  messageId: world.ids[subject],
  principal: world.principal,
});
const steps: Record<string, () => Promise<unknown>> = {
  "cancel due": () => cancelEmail(mail("due")),
  "cancel keyed": () => cancelEmailsOfRevokedKey({ ...world.actor, apiKeyId: world.keyId }),
  "cancel later": () => cancelEmail(mail("later")),
  "cancel planned": () => cancelBroadcast(own("planned")),
  "cancel running": () => cancelBroadcast(own("running")),
  "change planned": () =>
    updateScheduledBroadcast({ ...own("planned"), payload: { audience_id: world.audienceId } }),
  cron: () => reconcile(),
  "create broadcast": () =>
    createBroadcast({
      idempotencyKey: "news",
      payload: {
        audience_id: world.audienceId,
        from: `news@${DOMAIN}`,
        name: "News",
        template_id: world.templateId,
      },
      principal: { ...world.principal, apiKeyId: null },
    }),
  "delete ann": () =>
    deleteContact({ ...world.actor, audienceId: world.audienceId, contactId: world.annId }),
  "delete ended": () => deleteBroadcast(own("ended")),
  "delete audience": () => deleteAudience({ ...world.actor, audienceId: world.audienceId }),
  "deliver due": () => runJob({ kind: "message", messageId: world.ids.due }),
  "mark and delete ann": async () => {
    await updateTopLevelContact({ ...world.actor, contactId: world.annId, payload: { unsubscribed: true } });
    await deleteContact({ ...world.actor, audienceId: world.audienceId, contactId: world.annId });
  },
  "pause running": () => pauseBroadcast(own("running")),
  "process running": () => runJob({ broadcastId: world.ids.running, kind: "broadcast", orgId: world.actor.orgId }),
  "reschedule later": () =>
    rescheduleEmail({ ...mail("later"), payload: { scheduled_at: new Date(START + 5 * MINUTE).toISOString() } }),
  "resume paused": () => resumeBroadcast(own("paused")),
  "retry failed": () => retryEmail(mail("failed")),
  "send ended again": () => resendFailedBroadcastEmails(own("ended")),
  "send planned now": () => sendBroadcast({ ...own("planned"), payload: undefined }),
  "suppress bob": () =>
    createSuppression({ ...world.actor, payload: { email: "bob@example.net", reason: "complained" } }),
  "take over orphan": () => takeOverBroadcast(own("orphan")),
  "unsubscribe ann": () => unsubscribe({ token: world.token }),
};

beforeAll(async () => {
  Object.assign(process.env, environment);
  console.error = () => {};
  worker.__PAPERBOY_ENV__ = {
    EMAIL: {
      send: async ({ subject, to }: CloudflareEmailBuilder) => {
        mailed.push({ subject, to: String(to[0]) });
        return { messageId: `accepted-${mailed.length}` };
      },
    },
  };
  setJobQueueProducer({
    send: async (body, sent) =>
      void queue.push({ at: Date.now() + (sent?.delaySeconds ?? 0) * 1_000, body, retries: 0 }),
  });
  world = await buildWorld();
});
afterAll(() => {
  setJobQueueProducer(null);
  for (const [name, value] of original) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  console.error = originalError;
  delete worker.__PAPERBOY_ENV__;
  setSystemTime();
});

/** Let the queue and the cron go on until there is nothing left to do. */
async function settle() {
  for (let round = 0; round < 24 && unfinished() > 0; round += 1) {
    setSystemTime(new Date(Date.now() + 5 * MINUTE));
    await reconcile();
    for (let jobs = 0; ; jobs += 1) {
      if (jobs === 200) return false;
      const next = queue.findIndex(({ at }) => at <= Date.now());
      if (next < 0) break;
      const [job] = queue.splice(next, 1);
      await runJob(job.body).catch(() => {
        if (job.retries < 5) queue.push({ at: Date.now() + 2 ** job.retries * 1_000, body: job.body, retries: job.retries + 1 });
      });
    }
  }
  return true;
}
const unfinished = () =>
  (
    sqlite
      .query(
        `select (select count(*) from messages where status in ('queued', 'sending'))
              + (select count(*) from broadcasts where status in ('running', 'scheduled')) as n`,
      )
      .get() as { n: number }
  ).n;

/** Run `second` before call number `at` of `first`. */
async function overlap(first: string, second: string, at: number) {
  sqlite.close();
  open(SqliteDatabase.deserialize(world.snapshot, { strict: true } as never));
  setSystemTime(new Date(START));
  mailed = [];
  queue = [];
  const result = await runOverlapping(steps[first], steps[second], at);
  const during = mailed.length;
  const drained = await settle();
  return {
    calls: result.calls,
    done: { [first]: result.first, [second]: result.second ?? null },
    drained,
    during,
    ran: result.second !== undefined,
  };
}

function problems(result: Awaited<ReturnType<typeof overlap>>): string[] {
  const found: string[] = [];
  if (!result.drained) found.push(`jobs queue each other without end: ${JSON.stringify(queue.slice(0, 3))}`);
  const succeeded = (step: string) => step in result.done && result.done[step] === null;
  const count = (subject: string, to?: string) =>
    mailed.filter((entry) => entry.subject === subject && (!to || entry.to === to)).length;
  const seen = new Set<string>();
  for (const { subject, to } of mailed) {
    if (seen.has(subject + to)) found.push(`${subject} went to ${to} twice`);
    seen.add(subject + to);
  }
  if (succeeded("cancel due") && count("Due")) found.push("Due was sent though cancelled");
  if (succeeded("cancel later") && count("Later")) found.push("Later was sent though cancelled");
  if (succeeded("cancel keyed") !== (count("Keyed") === 0)) found.push("Keyed was sent though cancelled, or not sent");
  if (succeeded("cancel planned") && count("Planned") && !succeeded("send planned now")) {
    found.push("Planned was sent though cancelled");
  }
  if (!succeeded("cancel due") && count("Due") !== 1) found.push("Due was not sent");
  if (!succeeded("cancel later") && count("Later") !== 1) found.push("Later was not sent");
  if (succeeded("retry failed") !== (count("Failed") === 1)) found.push("Failed was not sent again as asked");
  const after = mailed.slice(result.during);
  if (succeeded("mark and delete ann") && after.some(({ to }) => to === "ann@example.net")) {
    found.push("ann got mail after being marked and deleted");
  }
  if (succeeded("unsubscribe ann") && after.some(({ to }) => to === "ann@example.net")) found.push("ann got mail after leaving");
  if (succeeded("suppress bob") && after.some(({ to }) => to === "bob@example.net")) found.push("bob got mail after complaining");
  if (succeeded("cancel running") && after.some(({ subject }) => subject === "Running")) {
    found.push("Running went on after it was cancelled");
  }
  // Cat never did anything that would keep a broadcast from arriving.
  const reaches = { Paused: succeeded("resume paused"), Planned: !succeeded("cancel planned"), Running: !succeeded("cancel running") && !succeeded("pause running") };
  if (succeeded("create broadcast") && count("News", "cat@example.net") !== 1) {
    found.push("News did not reach cat");
  }
  if (!("delete audience" in result.done)) {
    // An email whose broadcast is deleted at the same time may go either way.
    if (succeeded("send ended again") && !("delete ended" in result.done) && count("Ended", "cat@example.net") !== 1) {
      found.push("Ended did not reach cat when it was sent again");
    }
    if (succeeded("take over orphan") !== (count("Orphan", "cat@example.net") === 1)) {
      found.push("Orphan did not go out as it should");
    }
    for (const [subject, expected] of Object.entries(reaches)) {
      if (expected && count(subject, "cat@example.net") !== 1) found.push(`${subject} did not reach cat`);
    }
  }
  if (unfinished() > 0) found.push("something never finished");
  return found;
}

test("steps that overlap leave nothing sent twice, lost, or stuck", async () => {
  const repeatable = ["deliver due", "process running", "send ended again", "take over orphan"];
  expect(
    await everyOverlap(
      Object.keys(steps),
      (first, second) => first !== second || repeatable.includes(first),
      async (first, second, at) => {
        const result = await overlap(first, second, at);
        return { ...result, problems: problems(result) };
      },
    ),
  ).toEqual([]);
}, 600_000);
