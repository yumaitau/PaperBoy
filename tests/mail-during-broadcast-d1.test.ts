/** What a long broadcast does to the other mail of its organisation, such as sign-in codes. */
import "./support/d1-test-env";
import { afterEach, beforeEach, expect, mock, setSystemTime, test } from "bun:test";
import { eq } from "drizzle-orm";
import type { LocalDatabase } from "../src/db/local";
import { broadcasts, messages, orgs } from "../src/db/schema";
import { createAudience, importContacts } from "../src/lib/audiences";
import { createBroadcast, processBroadcastJob } from "../src/lib/broadcasts";
import { reconcilePendingJobs, setJobQueueProducer, type JobMessage } from "../src/lib/job-queue";
import { queueEmail } from "../src/lib/messages";
import { createTemplate, publishTemplate } from "../src/lib/templates";
import { installD1TestDatabase } from "./d1-test-helpers";
import { seedMember, seedOrg } from "./helpers/d1-seed";

// The Next.js half of the Worker is not used here.
mock.module("vinext/server/fetch-handler", () => ({
  default: { fetch: async () => new Response() },
}));
const { default: worker } = await import("../worker/index");
await import("../worker/jobs");

const START = Date.parse("2026-12-01T09:00:00Z");
const unsubscribeUrl = () => "https://paperboy.test/unsubscribe";
let local: LocalDatabase;
let jobs: JobMessage[];
let actor: { actorUserId: string; orgId: string };
beforeEach(async () => {
  local = installD1TestDatabase();
  jobs = [];
  setJobQueueProducer({ send: async (job) => void jobs.push(job) });
  const orgId = await seedOrg(local.db);
  actor = { actorUserId: await seedMember(local.db, [orgId], undefined, "owner"), orgId };
});
afterEach(() => {
  setJobQueueProducer(null);
  setSystemTime();
  // The Worker leaves its bindings to whatever runs next.
  delete (globalThis as { __PAPERBOY_ENV__?: unknown }).__PAPERBOY_ENV__;
  local.close();
});

async function broadcast(people: number) {
  const audience = await createAudience({ ...actor, payload: { name: "Readers" } });
  const csv = ["email", ...Array.from({ length: people }, (_, at) => `p${at}@example.net`)].join("\n");
  await importContacts({ ...actor, audienceId: audience.id, csv });
  const { id: templateId } = await createTemplate({ ...actor, payload: { name: "News", subject: "News", text: "News" } });
  await publishTemplate({ ...actor, templateId });
  const payload = { audience_id: audience.id, from: "news@shop.example.com", name: "News", template_id: templateId };
  const principal = { ...actor, apiKeyId: null, environment: "test", scopes: null } as const;
  return (await createBroadcast({ payload, principal }, { unsubscribeUrl })).id;
}
const code = () =>
  queueEmail({
    payload: { from: "login@shop.example.com", subject: "Your code", text: "123456", to: "ann@example.net" },
    principal: { ...actor, apiKeyId: null, environment: "test", scopes: null },
  });

test("a broadcast leaves room in every minute for an app's own emails", async () => {
  await local.db.update(orgs).set({ liveRateLimitPerMinute: 5, testRateLimitPerMinute: 10 }).where(eq(orgs.id, actor.orgId));
  setSystemTime(new Date(START));
  const id = await broadcast(20);
  const passedOn = [];
  for (let minute = 0; minute < 3; minute += 1) {
    setSystemTime(new Date(START + minute * 60_000));
    await processBroadcastJob({ broadcastId: id, orgId: actor.orgId }, { unsubscribeUrl });
    passedOn.push((await local.db.select().from(messages)).filter(({ subject }) => subject === "News").length);
    if (minute > 0) continue;
    // The room that is left is as large as promised, and no larger.
    await code();
    await code();
    await expect(code()).rejects.toMatchObject({ code: "RATE_LIMIT_EXCEEDED", limit: 10 });
  }
  expect(passedOn).toEqual([8, 16, 20]);
  expect((await local.db.select().from(broadcasts))[0].status).toBe("completed");
});

test("the smallest limit still lets a broadcast through", async () => {
  await local.db.update(orgs).set({ liveRateLimitPerMinute: 1, testRateLimitPerMinute: 2 }).where(eq(orgs.id, actor.orgId));
  setSystemTime(new Date(START));
  const id = await broadcast(1);
  await processBroadcastJob({ broadcastId: id, orgId: actor.orgId }, { unsubscribeUrl });
  expect((await local.db.select().from(broadcasts))[0].status).toBe("completed");
});

test("an email does not queue up behind the broadcast in its batch", async () => {
  const id = await broadcast(30);
  await processBroadcastJob({ broadcastId: id, orgId: actor.orgId }, { maxRecipientsPerRun: 8, unsubscribeUrl });
  const news = jobs.filter(({ kind }) => kind === "message");
  expect(news).toHaveLength(8);
  jobs.length = 0;
  await code();
  const [urgent] = jobs.filter(({ kind }) => kind === "message");
  // The cron, which finds what was lost on the way, tells them apart as well.
  jobs.length = 0;
  await reconcilePendingJobs();
  const again = jobs.filter(({ kind }) => kind === "message");
  expect(again).toHaveLength(9);
  for (const job of [...news, urgent]) expect(again).toContainEqual(job);
  // As the provider sees them, and it takes a moment for each.
  const live = { deliveryMode: "live", environment: "live", outboundProvider: "cloudflare-email" } as const;
  await local.db.update(messages).set(live);

  const subjects: string[] = [];
  let [busy, most] = [0, 0];
  const EMAIL = {
    send: async ({ subject }: { subject: string }) => {
      busy += 1;
      most = Math.max(most, busy);
      subjects.push(subject);
      await Bun.sleep(40);
      busy -= 1;
      return { messageId: crypto.randomUUID() };
    },
  };
  const said: string[] = [];
  const batch = [{ broadcastId: id, kind: "broadcast" as const, orgId: actor.orgId }, ...news, urgent];
  await worker.queue(
    {
      messages: batch.map((body) => ({
        ack: () => void said.push(body === urgent ? "code" : body.kind),
        attempts: 1,
        body,
        retry: () => void said.push("again"),
      })),
    } as never,
    { EMAIL } as never,
    { waitUntil() {} } as never,
  );
  expect(said.toSorted()).toEqual(["broadcast", "code", ...Array(8).fill("message")]);
  // Among the first to leave, and not after eight others and the rest of the broadcast.
  expect(subjects.indexOf("Your code")).toBeLessThan(5);
  // Several newsletters at a time, but not all of them at once.
  expect(most).toBeGreaterThan(2);
  expect(most).toBeLessThanOrEqual(5);
});

test("nor behind newsletters that the provider could not take at first", async () => {
  setSystemTime(new Date(START));
  const id = await broadcast(9);
  await processBroadcastJob({ broadcastId: id, orgId: actor.orgId }, { unsubscribeUrl });
  const live = { deliveryMode: "live", environment: "live", outboundProvider: "cloudflare-email" } as const;
  await local.db.update(messages).set(live);
  const subjects: string[] = [];
  let down = true;
  const EMAIL = {
    send: async ({ subject }: { subject: string }) => {
      if (down) throw Object.assign(new Error("Down"), { code: "E_INTERNAL_SERVER_ERROR" });
      subjects.push(subject);
      return { messageId: crypto.randomUUID() };
    },
  };
  const run = async () => {
    const batch = jobs.filter(({ kind }) => kind === "message");
    jobs.length = 0;
    await worker.queue(
      { messages: batch.map((body) => ({ ack() {}, attempts: 1, body, retry() {} })) } as never,
      { EMAIL } as never,
      { waitUntil() {} } as never,
    );
  };
  await run();
  expect(jobs.filter(({ kind }) => kind === "message")).toHaveLength(9);
  // It is back when they are due again, and that is when somebody signs in.
  down = false;
  setSystemTime(new Date(START + 10 * 60_000));
  await code();
  await local.db.update(messages).set(live);
  await run();
  expect(subjects).toHaveLength(10);
  expect(subjects.indexOf("Your code")).toBeLessThan(5);
});
