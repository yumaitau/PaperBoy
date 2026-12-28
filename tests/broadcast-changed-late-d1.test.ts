/** Broadcasts that are edited or deleted shortly before, or while, they go out. */
import { afterAll, afterEach, beforeAll, beforeEach, expect, setSystemTime, test } from "bun:test";
import { eq } from "drizzle-orm";
import type { LocalDatabase } from "../src/db/local";
import { messages, orgs } from "../src/db/schema";
import { createAudience, importContacts } from "../src/lib/audiences";
import { createBroadcast, deleteBroadcast, updateScheduledBroadcast } from "../src/lib/broadcasts";
import { setJobQueueProducer, type JobMessage } from "../src/lib/job-queue";
import { createTemplate, publishTemplate } from "../src/lib/templates";
import type { CloudflareEmailBuilder } from "../src/lib/workers-runtime";
import { reconcile, runJob } from "../worker/jobs";
import { installD1TestDatabase } from "./d1-test-helpers";
import { seedMember, seedOrg, seedVerifiedDomain } from "./helpers/d1-seed";

const MINUTE = 60_000;
const DOMAIN = "news.example.com";
const environment = {
  PAPERBOY_CLOUDFLARE_EMAIL_SENDER_DOMAINS: DOMAIN,
  PAPERBOY_PUBLIC_URL: "https://paperboy.example.com",
  PAPERBOY_UNSUBSCRIBE_SIGNING_KEY: Buffer.alloc(32, 7).toString("base64"),
};
const original = Object.keys(environment).map((name) => [name, process.env[name]] as const);
const worker = globalThis as { __PAPERBOY_ENV__?: unknown };

let local: LocalDatabase;
let actor: { actorUserId: string; orgId: string };
let audienceId: string;
let mailed: string[];
let beforeSending: () => Promise<void>;
let queue: { at: number; body: JobMessage }[];

beforeAll(() => void Object.assign(process.env, environment));
afterAll(() => {
  for (const [name, value] of original) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});
beforeEach(async () => {
  setSystemTime(new Date("2026-12-01T00:00:00Z"));
  local = installD1TestDatabase();
  mailed = [];
  queue = [];
  beforeSending = async () => {};
  worker.__PAPERBOY_ENV__ = {
    EMAIL: {
      send: async ({ subject, to }: CloudflareEmailBuilder) => {
        await beforeSending();
        mailed.push(`${subject}: ${String(to[0])}`);
        return { messageId: `accepted-${mailed.length}` };
      },
    },
  };
  setJobQueueProducer({
    send: async (body, sent) => void queue.push({ at: Date.now() + (sent?.delaySeconds ?? 0) * 1_000, body }),
  });
  const orgId = await seedOrg(local.db);
  actor = { actorUserId: await seedMember(local.db, [orgId], undefined, "owner"), orgId };
  await seedVerifiedDomain(local.db, orgId, DOMAIN);
  await local.db.update(orgs).set({ outboundProvider: "cloudflare-email" }).where(eq(orgs.id, orgId));
  audienceId = (await createAudience({ ...actor, payload: { name: "Readers" } })).id;
  await importContacts({ ...actor, audienceId, csv: "email,name\nann@example.net,Ann\nbob@example.net,Bob" });
});
afterEach(() => {
  setJobQueueProducer(null);
  delete worker.__PAPERBOY_ENV__;
  setSystemTime();
  local.close();
});

/** What the queue and the cron do in this many minutes. */
async function run(minutes: number) {
  for (let minute = 0; minute < minutes; minute += 1) {
    setSystemTime(new Date(Date.now() + MINUTE));
    await reconcile();
    for (;;) {
      const next = queue.findIndex(({ at }) => at <= Date.now());
      if (next < 0) break;
      const [job] = queue.splice(next, 1);
      await runJob(job!.body);
    }
  }
}

async function broadcast(template: Record<string, unknown>, inMinutes?: number) {
  const own = await createTemplate({ ...actor, payload: { name: crypto.randomUUID(), subject: "News", ...template } });
  await publishTemplate({ ...actor, templateId: own.id });
  return createBroadcast({
    payload: {
      audience_id: audienceId,
      from: `news@${DOMAIN}`,
      name: "News",
      ...(inMinutes && { scheduled_for: new Date(Date.now() + inMinutes * MINUTE).toISOString() }),
      template_id: own.id,
    },
    principal: { ...actor, apiKeyId: null, environment: "live", scopes: null },
  });
}
const everybody = (subject: string) => [`${subject}: ann@example.net`, `${subject}: bob@example.net`];

test("a required variable may be edited out of a planned broadcast", async () => {
  const inHtml = await broadcast({ html: "<p>Hi {{name}}</p>", required_variables: ["name"], subject: "One" }, 30);
  const inSubject = await broadcast({ html: "<p>Hi</p>", required_variables: ["name"], subject: "{{name}}!" }, 30);
  const still = await broadcast(
    { html: "<p>{{name}}, {{email}}</p>", required_variables: ["name", "email"], subject: "Three" },
    30,
  );
  const edit = (broadcastId: string, payload: object) =>
    updateScheduledBroadcast({ ...actor, broadcastId, payload });
  await edit(inHtml.id, { html: "<p>Hello all</p>" });
  await edit(inSubject.id, { subject: "Two" });
  expect((await edit(still.id, { html: "<p>{{email}}</p>" })).templateRequiredVariables).toEqual(["email"]);
  await run(35);
  expect(mailed.toSorted()).toEqual([...everybody("One"), ...everybody("Three"), ...everybody("Two")]);
});

test("a template that shows the whole contact is refused before anybody misses out", async () => {
  await expect(broadcast({ html: "<p>Hi {{contact}}</p>" })).rejects.toMatchObject({
    issues: [{ field: "variables", message: expect.stringContaining("fill in contact.") }],
  });
  // Any other unknown variable is left blank for callers of the API.
  await broadcast({ html: "<p>Hi {{nickname}}</p>" });
  await run(2);
  expect(mailed.toSorted()).toEqual(everybody("News"));
});

test("nothing of a deleted broadcast goes out, also if the provider had put it off", async () => {
  const { id } = await broadcast({ html: "<p>Oops</p>" });
  let attempts = 0;
  beforeSending = async () => {
    attempts += 1;
    if (attempts === 1) await deleteBroadcast({ ...actor, broadcastId: id });
    throw Object.assign(new Error("Try later"), { code: "E_RATE_LIMIT_EXCEEDED" });
  };
  await run(1);
  beforeSending = async () => {};
  await run(30);
  expect(attempts).toBe(1);
  expect(mailed).toEqual([]);
  const left = await local.db.select({ status: messages.status }).from(messages);
  expect(left).toEqual([{ status: "cancelled" }, { status: "cancelled" }]);
});
