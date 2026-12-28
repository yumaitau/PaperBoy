/** What an uptime monitor is told, and when. */
import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { GET } from "../src/app/api/health/route";
import type { LocalDatabase } from "../src/db/local";
import { touchJobHeartbeat } from "../src/lib/job-heartbeat";
import { setJobQueueProducer } from "../src/lib/job-queue";
import { queueEmail } from "../src/lib/messages";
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

test("a database that does not answer is a problem", async () => {
  local.close();
  expect(await health()).toEqual(down("database"));
});
