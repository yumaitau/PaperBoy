import "./support/d1-test-env";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { installTestDatabase, type LocalDatabase } from "../src/db/local";
import { events, messages } from "../src/db/schema";
import { recordMessageEvent } from "../src/lib/message-events";
import { seedMember, seedOrg } from "./helpers/d1-seed";

// After the "server-only" stand-in above is in place.
const { getPaperBoyDashboard, getPaperBoyDashboardExport } = await import("../src/lib/dashboard");

const DAY = 24 * 60 * 60 * 1000;
const TYPES = ["delivered", "opened", "clicked", "bounced", "complained"] as const;
let local: LocalDatabase;
let orgId: string;
let actorUserId: string;

beforeEach(async () => {
  local = installTestDatabase();
  orgId = await seedOrg(local.db);
  actorUserId = await seedMember(local.db, [orgId]);
});
afterEach(() => local.close());

function sentAt(createdAt: Date, owner = orgId, environment: "live" | "test" = "live") {
  return {
    createdAt,
    environment,
    from: "news@example.com",
    id: crypto.randomUUID(),
    orgId: owner,
    sentAt: createdAt,
    status: "sent" as const,
    subject: "News",
    textBody: "News",
    to: ["reader@example.net"],
  };
}

test("a message counts once however often its delivery is reported", async () => {
  const now = new Date("2026-12-26T03:00:00Z");
  const message = sentAt(new Date(now.getTime() - DAY));
  await local.seed.insert(messages).values(message);
  // PaperBoy records delivery itself, and Amazon SES then reports it as well.
  for (const [type, hoursAgo] of [["delivered", 24], ["delivered", 23], ["bounced", 5], ["bounced", 1]] as const) {
    await recordMessageEvent({
      createdAt: new Date(now.getTime() - hoursAgo * 60 * 60 * 1000),
      messageId: message.id,
      type,
    });
  }
  const { metrics, series } = await getPaperBoyDashboard({
    actorUserId,
    now,
    orgId,
    range: 7,
    timeZone: "UTC",
  });
  const values = Object.fromEntries(metrics.map(({ id, value }) => [id, value]));
  expect(values).toMatchObject({ bounced: 1, delivered: 1 });
  expect(series.map(({ delivered }) => delivered)).toEqual([0, 0, 0, 0, 0, 1, 0]);
});

test("the dashboard matches a plain count, also across clock changes", async () => {
  let seed = 11;
  const random = () => (seed = (seed * 48_271) % 2_147_483_647) / 2_147_483_647;
  const otherOrg = await seedOrg(local.db, "Other");
  // Sydney's clocks go forward on 4 October 2026.
  const now = new Date("2026-10-06T03:20:00Z");
  const mail = Array.from({ length: 400 }, () => {
    const owner = random() < 0.1 ? otherOrg : orgId;
    return sentAt(new Date(now.getTime() - random() * (random() < 0.2 ? 200 : 62) * DAY), owner, random() < 0.2 ? "test" : "live");
  });
  const recorded = mail.flatMap((message) =>
    TYPES.flatMap((type, sequence) =>
      random() < 0.5
        ? [{ createdAt: new Date(message.createdAt.getTime() + random() * 2 * DAY), message, sequence, type }]
        : [],
    ),
  );
  await local.seed.insert(messages).values(mail);
  await local.seed.insert(events).values(
    recorded.map(({ message, ...event }) => ({ ...event, messageId: message.id })),
  );

  for (const timeZone of ["Australia/Sydney", "America/New_York", "Asia/Kathmandu"]) {
    const day = (date: Date) => date.toLocaleDateString("en-CA", { timeZone });
    const shift = (key: string, days: number) =>
      new Date(Date.parse(`${key}T00:00:00Z`) + days * DAY).toISOString().slice(0, 10);
    const today = day(now);
    // What a test key sends reaches nobody, and does not count.
    const own = recorded.filter(({ message }) => message.orgId === orgId && message.environment === "live");
    const between = (type: string, from: string, to: string) =>
      own.filter(
        (event) => event.type === type && day(event.createdAt) >= from && day(event.createdAt) <= to,
      ).length;
    for (const range of [7, 30, "all"] as const) {
      const { metrics, series } = await getPaperBoyDashboard({ actorUserId, now, orgId, range, timeZone });
      const from = range === "all" ? "0000" : shift(today, 1 - range);
      for (const { id, trend, value } of metrics) {
        expect(value, `${timeZone} ${range} ${id}`).toBe(between(id, from, today));
        expect(trend.reduce((sum, count) => sum + count, 0)).toBe(value!);
      }
      if (range === "all") continue;
      expect(series.at(-1)?.bucket).toBe(today);
      for (const { bucket, delivered } of series) {
        expect(delivered, `${timeZone} ${bucket}`).toBe(between("delivered", bucket, bucket));
      }
    }
  }
});

test("the export has live mail only, and the recent list has all of it", async () => {
  const now = new Date("2026-12-26T03:00:00Z");
  const [live, trial] = (["live", "test"] as const).map((environment) => ({
    ...sentAt(new Date(now.getTime() - DAY), orgId, environment),
    subject: environment,
  }));
  await local.seed.insert(messages).values([live!, trial!]);
  const { dashboard, messages: exported } = await getPaperBoyDashboardExport({
    actorUserId,
    now,
    orgId,
    range: 7,
    timeZone: "UTC",
  });
  expect(exported.map(({ subject }) => subject)).toEqual(["live"]);
  expect(dashboard.recentEmails.map(({ subject }) => subject).toSorted()).toEqual(["live", "test"]);
});
