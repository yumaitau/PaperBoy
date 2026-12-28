/** What an uptime monitor is told, and when. */
import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { GET } from "../src/app/api/health/route";
import { readdirSync } from "node:fs";
import { eq } from "drizzle-orm";
import { setDatabase } from "../src/db";
import type { LocalDatabase } from "../src/db/local";
import { messages } from "../src/db/schema";
import { countHeldByDailyLimit } from "../src/lib/daily-limit";
import { touchJobHeartbeat } from "../src/lib/job-heartbeat";
import { setJobQueueProducer } from "../src/lib/job-queue";
import { queueEmail } from "../src/lib/messages";
import { cloudflareEmailDeliveryError } from "../src/lib/cloudflare-email-adapter";
import { postgresWorkerStore as store } from "../src/lib/postgres-worker-store";
import { processNextMessage } from "../src/lib/worker-core";
import { runJob } from "../worker/jobs";
import { installD1TestDatabase } from "./d1-test-helpers";
import { seedOrg, seedVerifiedDomain } from "./helpers/d1-seed";

const MINUTE = 60_000;
const START = Date.parse("2026-12-01T00:00:00Z");
let local: LocalDatabase;
let orgId: string;

beforeEach(async () => {
  setSystemTime(new Date(START));
  local = installD1TestDatabase();
  setJobQueueProducer({ send: async () => {} });
  orgId = await seedOrg(local.db);
  await seedVerifiedDomain(local.db, orgId, "shop.example.com");
  await touchJobHeartbeat({ workerId: "cf-cron" });
});
afterEach(() => {
  setJobQueueProducer(null);
  setSystemTime();
  local.close();
});

async function health() {
  const response = await GET();
  expect(response.headers.get("cache-control")).toBe("no-store");
  return [response.status, await response.json()];
}
/** Later, with the cron still running every minute. */
async function later(minutes: number) {
  setSystemTime(new Date(START + minutes * MINUTE));
  await touchJobHeartbeat({ workerId: "cf-cron" });
}
const queue = async (scheduled_at?: string) =>
  (
    await queueEmail({
      payload: { from: "a@shop.example.com", scheduled_at, subject: "Hello", text: "Hello", to: "ann@example.net" },
      principal: { actorUserId: null, apiKeyId: null, environment: "test", orgId, scopes: null },
    })
  ).id;
const down = (...problems: string[]) => [503, { problems, status: "unavailable" }];
const ok = [200, { status: "ok" }];

test("a stopped cron is a problem, one late run is not", async () => {
  expect(await health()).toEqual(ok);
  setSystemTime(new Date(START + 2 * MINUTE));
  expect(await health()).toEqual(ok);
  setSystemTime(new Date(START + 3 * MINUTE));
  expect(await health()).toEqual(down("jobs"));
});

test("email that nobody takes from the queue is a problem until it has gone", async () => {
  const id = await queue();
  await later(29);
  expect(await health()).toEqual(ok);
  await later(31);
  expect(await health()).toEqual(down("overdue_email"));
  await runJob({ kind: "message", messageId: id });
  expect(await health()).toEqual(ok);
});

test("email that waits for its time is none", async () => {
  await queue(new Date(START + 24 * 60 * MINUTE).toISOString());
  await later(60);
  expect(await health()).toEqual(ok);
});

test("a provider that takes no more today is a problem until the mail has gone", async () => {
  const id = await queue();
  const held = { lastErrorCode: "cloudflare_e_daily_limit_exceeded", nextAttemptAt: new Date(START + 60 * MINUTE) };
  await local.db.update(messages).set(held).where(eq(messages.id, id));
  expect(await health()).toEqual(down("daily_limit"));
  expect(await countHeldByDailyLimit({ orgId })).toBe(1);
  expect(await countHeldByDailyLimit({ orgId: crypto.randomUUID() })).toBe(0);
  await later(61);
  await runJob({ kind: "message", messageId: id });
  expect(await health()).toEqual(ok);
  // One address that is put off is not the whole of the mail.
  const other = await queue(new Date(START + 200 * MINUTE).toISOString());
  await local.db.update(messages).set({ lastErrorCode: "smtp_unavailable" }).where(eq(messages.id, other));
  expect(await health()).toEqual(ok);
});

test("an email moved to another day is not held by today's limit", async () => {
  const id = await queue();
  const moved = {
    lastErrorCode: "cloudflare_e_daily_limit_exceeded",
    nextAttemptAt: new Date(START + 20 * 24 * 60 * MINUTE),
  };
  await local.db.update(messages).set(moved).where(eq(messages.id, id));
  expect(await health()).toEqual(ok);
  expect(await countHeldByDailyLimit({ orgId })).toBe(0);
});

test("a provider that cannot be reached or refuses the account is a problem until mail goes again", async () => {
  /** One attempt at whatever is due, by a provider that answers with this error. */
  const attempt = (code?: string) =>
    processNextMessage({
      adapter: {
        name: "cloudflare-email",
        send: async () => {
          if (code !== undefined) throw cloudflareEmailDeliveryError({ code }, new Date());
          return { providerMessageId: null };
        },
      },
      deliveryModes: ["live"],
      store,
      workerId: "test",
    });
  // A provider needs credentials to be chosen, which is not what this is about.
  const queueLive = async () => {
    const live = { deliveryMode: "live", environment: "live", outboundProvider: "cloudflare-email" } as const;
    await local.db.update(messages).set(live).where(eq(messages.id, await queue()));
  };
  await queueLive();
  expect(await attempt("")).toMatchObject({ state: "retry" });
  // Once can be a hiccup.
  expect(await health()).toEqual(ok);
  await later(5);
  expect(await attempt("E_SERVICE_UNAVAILABLE")).toMatchObject({ state: "retry" });
  expect(await health()).toEqual(down("provider"));
  // What a test key sends never leaves, and says nothing about the provider.
  await runJob({ kind: "message", messageId: await queue() });
  expect(await health()).toEqual(down("provider"));
  await queueLive();
  await later(6);
  expect(await attempt()).toMatchObject({ state: "sent" });
  expect(await health()).toEqual(ok);
  await later(20);
  expect(await attempt()).toMatchObject({ state: "sent" });

  // A refused address is about that person.
  await queueLive();
  expect(await attempt("E_RECIPIENT_SUPPRESSED")).toMatchObject({ state: "failed" });
  expect(await health()).toEqual(ok);
  await later(21);
  await queueLive();
  expect(await attempt("E_SENDER_DOMAIN_NOT_CONFIGURED")).toMatchObject({ state: "failed" });
  expect(await health()).toEqual(down("provider"));
  // Nobody has sent anything since, so nobody knows any more.
  await later(21 + 6 * 60);
  expect(await health()).toEqual(ok);
});

test("a provider that fails scheduled mail, or has lost its keys, is a problem too", async () => {
  const minutes = (count: number) => new Date(Date.now() + count * MINUTE);
  const email = async (values: object) => {
    const id = await queue();
    const live = { deliveryMode: "live", environment: "live", outboundProvider: "cloudflare-email" } as const;
    await local.db.update(messages).set({ ...live, ...values }).where(eq(messages.id, id));
    return id;
  };
  const failed = { attemptCount: 5, failedAt: minutes(0), failureReason: "No.", status: "failed" } as const;
  const sent = { attemptCount: 1, sentAt: minutes(0), status: "sent" } as const;
  // Written a week ago for today, and another has gone out in between.
  await email({
    ...failed,
    createdAt: minutes(-7 * 24 * 60),
    lastAttemptAt: minutes(-5),
    lastErrorCode: "cloudflare_e_sender_not_verified",
    nextAttemptAt: minutes(-5),
  });
  await email({ ...sent, createdAt: minutes(-60), nextAttemptAt: minutes(-60) });
  expect(await health()).toEqual(down("provider"));
  await email({ ...sent, createdAt: minutes(-14 * 24 * 60), nextAttemptAt: minutes(-1) });
  expect(await health()).toEqual(ok);
  await email({
    attemptCount: 2,
    lastAttemptAt: minutes(1),
    lastErrorCode: "provider_configuration_error",
    nextAttemptAt: minutes(6),
  });
  expect(await health()).toEqual(down("provider"));
});

test("a database without room for more is a problem", async () => {
  let bytes = 9.4e9;
  setDatabase(
    new Proxy(local.db, {
      get(target, property) {
        const value = Reflect.get(target, property);
        if (typeof value !== "function") return value;
        // D1 reports its size with every answer.
        return property === "run" ? async () => ({ meta: { size_after: bytes } }) : value.bind(target);
      },
    }),
  );
  expect(await health()).toEqual(ok);
  bytes = 9.6e9;
  expect(await health()).toEqual(down("database_full"));
});

test("a version deployed without its migrations is a problem, although mail goes out", async () => {
  const files = readdirSync("migrations").filter((name) => name.endsWith(".sql")).toSorted();
  local.sqlite.exec("create table d1_migrations (id integer primary key, name text unique)");
  const apply = local.sqlite.query("insert into d1_migrations (name) values (?)");
  for (const file of files.slice(0, -1)) apply.run(file);
  await runJob({ kind: "message", messageId: await queue() });
  expect(await health()).toEqual(down("migrations"));
  apply.run(files.at(-1)!);
  expect(await health()).toEqual(ok);
  // The earlier version on a database that is ahead of it, as after going back.
  apply.run("9999_later.sql");
  expect(await health()).toEqual(ok);
});

test("a database that does not answer is a problem", async () => {
  local.close();
  expect(await health()).toEqual(down("database"));
});
