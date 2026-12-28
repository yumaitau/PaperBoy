import { afterEach, beforeEach, mock, test } from "bun:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { installTestDatabase, type LocalDatabase } from "../src/db/local";
import { broadcastRecipients, broadcasts, domains, events, messages, orgMembers, orgs, users } from "../src/db/schema";
import { dashboardWindow, localDateKey } from "../src/lib/dashboard-range";

mock.module("server-only", () => ({}));
const { getPaperBoyDashboard, getPaperBoyDashboardExport } = await import(
  "../src/lib/dashboard"
);

// listBroadcasts is ported to D1 separately; its smoke check runs once
// broadcasts.ts no longer depends on Postgres-only SQL.

let local: LocalDatabase;
beforeEach(() => {
  local = installTestDatabase();
});
afterEach(() => local.close());

async function seed() {
  const { db } = local;
  const orgId = randomUUID();
  const otherOrgId = randomUUID();
  const actorUserId = randomUUID();
  const domainId = randomUUID();
  const messageId = randomUUID();
  const earlierMessageId = randomUUID();
  const now = new Date("2026-10-05T12:00:00Z");
  const eventRows = [
    ["2026-01-01T00:00:00Z", "delivered", messageId],
    ["2026-09-21T14:00:00Z", "delivered", messageId],
    ["2026-09-28T13:59:59.999Z", "delivered", messageId],
    ["2026-09-28T14:00:00Z", "delivered", messageId],
    ["2026-10-03T15:59:59.999Z", "bounced", messageId],
    ["2026-10-03T16:00:00Z", "complained", messageId],
    ["2026-10-04T12:59:59.999Z", "opened", messageId],
    ["2026-10-04T12:59:59.999Z", "clicked", messageId],
    ["2026-09-25T12:00:00Z", "clicked", earlierMessageId],
    ["2026-10-04T13:00:00Z", "delivered", messageId],
    ["2026-10-05T13:00:00Z", "delivered", messageId],
    ["2026-10-07T00:00:00Z", "delivered", messageId],
    ["2026-10-04T00:00:00Z", "queued", messageId],
    ...Array.from({ length: 500 }, () => ["2026-10-04T00:00:00Z", "delivered", messageId]),
  ].map(([createdAt, type, id]) => ({ createdAt: new Date(createdAt), type: type as any, messageId: id }));
  // The dashboard counts messages, so each repeated report belongs to its own.
  const seen = new Set<string>();
  for (const event of eventRows) {
    const key = `${event.type} ${event.messageId}`;
    if (seen.has(key)) event.messageId = randomUUID();
    seen.add(key);
  }
  const repeats = eventRows
    .map((event) => event.messageId)
    .filter((id) => id !== messageId && id !== earlierMessageId);
  await local.seed.insert(orgs).values([{ id: orgId, name: "Performance test" }, { id: otherOrgId, name: "Other tenant" }]);
  await local.seed.insert(users).values({ id: actorUserId, email: `${actorUserId}@example.com`, name: "Owner" });
  await local.seed.insert(orgMembers).values({ orgId, userId: actorUserId, role: "owner" });
  await local.seed.insert(domains).values({ id: domainId, orgId, name: `${domainId}.example.com` });
  await local.seed.insert(messages).values([
    { id: messageId, orgId, domainId, environment: "live" as const, from: "sender@example.com", to: ["reader@example.com"], subject: "Performance", textBody: "Hello", createdAt: now },
    { id: earlierMessageId, orgId, domainId, environment: "live" as const, from: "sender@example.com", to: ["reader@example.com"], subject: "Earlier click", textBody: "Hello", createdAt: new Date("2026-09-25T12:00:00Z") },
    ...repeats.map((id) => ({ id, orgId, domainId, environment: "live" as const, from: "sender@example.com", to: ["reader@example.com"], subject: "Repeat", textBody: "Hello", createdAt: new Date("2025-01-01T00:00:00Z") })),
  ]);
  await local.seed.insert(events).values(eventRows);
  return { actorUserId, eventRows, now, orgId, otherOrgId };
}

test("dashboard aggregation preserves timezone totals", async () => {
  const { db } = local;
  const { actorUserId, eventRows, now, orgId, otherOrgId } = await seed();
  const started = performance.now();
  // ICU versions differ on Kathmandu's canonical spelling; use the runtime's
  // accepted name so this exercises Nepal's UTC+05:45 offset, not the fallback.
  const kathmanduTimeZone = Intl.supportedValuesOf("timeZone").find((timeZone: string) =>
    timeZone === "Asia/Kathmandu" || timeZone === "Asia/Katmandu"
  );
  assert.ok(kathmanduTimeZone, "runtime must support Kathmandu");
  assert.equal(localDateKey(new Date("2026-09-28T18:14:59.999Z"), kathmanduTimeZone), "2026-09-28");
  assert.equal(localDateKey(new Date("2026-09-28T18:15:00Z"), kathmanduTimeZone), "2026-09-29");

  for (const timeZone of ["Australia/Sydney", "America/New_York", kathmanduTimeZone, "UTC"]) {
    for (const range of [7, 14, 30, "all"] as const) {
      const dashboard = await getPaperBoyDashboard({ actorUserId, orgId, now, range, timeZone });
      const window = dashboardWindow({ range, today: localDateKey(now, timeZone) });
      for (const type of ["delivered", "opened", "clicked", "bounced", "complained"]) {
        const matching = eventRows.filter((event) => event.type === type).map((event) => localDateKey(event.createdAt, timeZone));
        const current = matching.filter((date) => (!window.currentStartKey || date >= window.currentStartKey) && date < window.endKey).length;
        const previous = matching.filter((date) => window.previousStartKey && date >= window.previousStartKey && date < window.currentStartKey!).length;
        const metric = dashboard.metrics.find((metric) => metric.id === type)!;
        assert.equal(metric.value, current, `${timeZone}/${range}/${type}`);
        assert.equal(metric.delta, range === "all" ? null : previous === 0 ? current === 0 ? 0 : null : Number(((current - previous) / previous * 100).toFixed(1)), `${timeZone}/${range}/${type}: ${current}/${previous}`);
        assert.equal(dashboard.series.reduce((total, point: any) => total + point[type], 0), current);
        for (const point of dashboard.series as any[]) {
          const expected = matching.filter((date) =>
            (!window.currentStartKey || date >= window.currentStartKey) &&
            date < window.endKey &&
            (dashboard.bucket === "month" ? date.slice(0, 7) : date) === point.bucket
          ).length;
          assert.equal(point[type], expected, `${timeZone}/${range}/${type}/${point.bucket}`);
        }
      }
      assert.equal(dashboard.recentEmails[0].status, "complained");
      assert.equal(dashboard.recentEmails[1].status, "clicked");
    }
  }
  // Smoke check: 16 dashboards over ~500 events stay well inside a request budget.
  assert.ok(performance.now() - started < 5_000, "dashboard aggregation is unexpectedly slow");
  await assert.rejects(getPaperBoyDashboard({ actorUserId, orgId: otherOrgId, now, range: 7, timeZone: "UTC" }));
  await assert.rejects(getPaperBoyDashboardExport({ actorUserId, orgId: otherOrgId, now, range: 7, timeZone: "UTC" }));
  const exported = await getPaperBoyDashboardExport({ actorUserId, orgId, now, range: 7, timeZone: "UTC" });
  assert.equal(exported.messagesTruncated, false);
  assert.equal(exported.messages.length, 1);
  assert.equal(exported.dashboard.metrics.find((m) => m.id === "delivered")?.value, 502);
  await local.seed.insert(orgMembers).values({ orgId: otherOrgId, userId: actorUserId, role: "owner" });
  const empty = await getPaperBoyDashboard({ actorUserId, orgId: otherOrgId, now, range: "all", timeZone: "UTC" });
  assert.equal(empty.metrics[0].value, 0);
  assert.deepEqual(empty.recentEmails, []);

  // Dashboard loads (including recent-email event status resolution) run in a single D1 batch.
  let batchCalls = 0;
  let totalStatements = 0;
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
    totalStatements += 1;
    if (!insideBatch) standaloneStatements += 1;
    return originalQuery(...args);
  }) as typeof local.sqlite.query;
  try {
    const singleTrip = await getPaperBoyDashboard({
      actorUserId,
      orgId,
      now,
      range: 7,
      timeZone: "UTC",
    });
    assert.equal(batchCalls, 1);
    assert.equal(standaloneStatements, 0);
    assert.equal(totalStatements, 3);
    assert.equal(singleTrip.recentEmails[0].status, "complained");
    assert.equal(singleTrip.recentEmails[1].status, "clicked");
  } finally {
    (local.db as unknown as { batch: typeof local.db.batch }).batch = originalBatch;
    local.sqlite.query = originalQuery;
  }
});

test("broadcast list reports grouped progress (smoke)", async () => {
  const { db } = local;
  const { actorUserId, orgId, otherOrgId } = await seed();
  const { listBroadcasts } = await import("../src/lib/broadcasts");
  const broadcastRows = Array.from({ length: 40 }, (_, index) => ({ id: randomUUID(), orgId, name: `Broadcast ${index}`, from: "sender@example.com", templateName: "Test", templateSubject: "Test", templateText: "Hello", environment: "test" }));
  await local.seed.insert(broadcasts).values(broadcastRows as never);
  const statuses = ["pending", "processing", "queued", "suppressed", "failed", "cancelled"];
  await local.seed.insert(broadcastRecipients).values(broadcastRows.slice(1).flatMap((broadcast) => statuses.map((status, position) => ({ broadcastId: broadcast.id, status, position, email: `reader-${position}@example.com` }))) as never);
  const listed: any[] = await listBroadcasts({ actorUserId, orgId } as never);
  assert.equal(listed.length, 40);
  assert.equal(listed.find((row) => row.id === broadcastRows[0].id).progress.total, 0);
  for (const row of listed.filter((row) => row.id !== broadcastRows[0].id)) {
    assert.equal(row.progress.total, 6);
    for (const status of statuses) assert.equal(row.progress[status], 1);
  }
  // A member of another org sees none of this org's broadcasts.
  await local.seed.insert(orgMembers).values({ orgId: otherOrgId, userId: actorUserId, role: "owner" });
  assert.deepEqual(await listBroadcasts({ actorUserId, orgId: otherOrgId } as never), []);
});
