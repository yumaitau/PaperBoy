import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { installTestDatabase, type LocalDatabase } from "../src/db/local";
import { domains, events, messages, orgMembers, orgs, users } from "../src/db/schema";
import { getEmailMetrics, parseMetricsQuery, senderDomain } from "../src/lib/email-metrics";
import { messageApiServices } from "../src/lib/message-api-services";

let local: LocalDatabase;
beforeEach(() => {
  local = installTestDatabase();
});
afterEach(() => local.close());

type Row = typeof messages.$inferInsert & { domainId: string; from: string; id: string; status: string; tags: { name: string; value: string }[] };

async function metricsFixture() {
  const { db } = local;
  const orgId = randomUUID();
  const otherOrgId = randomUUID();
  const actorUserId = `metrics-${randomUUID()}`;
  const domainIds = [randomUUID(), randomUUID()];
  const broadcastIds = [randomUUID(), randomUUID()];
  const emailIds = Array.from({ length: 4 }, () => randomUUID());
  const foreignEmailId = randomUUID();
  const foreignDomainId = randomUUID();
  const rows: Row[] = emailIds.map((id, index) => ({
    id,
    orgId,
    domainId: domainIds[index % 2],
    from: `sender@${index % 2 === 0 ? "alpha" : "beta"}.example.net`,
    to: ["reader@example.net"],
    subject: "Metrics ID filter regression",
    textBody: "Synthetic metrics fixture",
    createdAt: new Date("2026-10-01T12:00:00Z"),
    status: index === 1 ? "failed" : "sent",
    sentAt: index === 1 ? null : new Date("2026-10-01T12:01:00Z"),
    failedAt: index === 1 ? new Date("2026-10-01T12:01:00Z") : null,
    failureReason: index === 1 ? "Synthetic provider rejection" : null,
    // An unrelated tag with a matching value must not match broadcast_id.
    tags: [{ name: index === 3 ? "other" : "broadcast_id", value: broadcastIds[index < 2 ? 0 : 1] }],
  })) as Row[];

  await local.seed.insert(orgs).values([
    { id: orgId, name: "Metrics ID filters" },
    { id: otherOrgId, name: "Other metrics tenant" },
  ]);
  await local.seed.insert(users).values({ id: actorUserId, email: `${actorUserId}@example.net`, name: "Metrics operator" });
  await local.seed.insert(orgMembers).values({ orgId, userId: actorUserId, role: "owner" });
  await local.seed.insert(domains).values([
    { id: domainIds[0], orgId, name: "alpha.example.net" },
    { id: domainIds[1], orgId, name: "beta.example.net" },
    { id: foreignDomainId, orgId: otherOrgId, name: "other.example.net" },
  ]);
  await local.seed.insert(messages).values([
    ...rows,
    { ...rows[0], id: randomUUID(), createdAt: new Date("2026-09-01T12:00:00Z") },
    { ...rows[0], id: foreignEmailId, orgId: otherOrgId, domainId: foreignDomainId },
  ] as never);

  const metrics = (filters: Record<string, unknown> = {}) =>
    getEmailMetrics({
      actorUserId,
      orgId,
      environment: "test",
      query: parseMetricsQuery({
        start_date: "2026-10-01T00:00:00Z",
        end_date: "2026-10-02T00:00:00Z",
        metrics: "sent,failed",
        ...filters,
      }),
    });
  return { actorUserId, broadcastIds, domainIds, emailIds, foreignDomainId, foreignEmailId, metrics, orgId, rows };
}

function expectedTotals(rows: Row[]) {
  return { sent: rows.length, failed: rows.filter((row) => row.status === "failed").length };
}

describe("metrics ID filters", () => {
  for (const field of ["email_id", "domain_id", "broadcast_id"] as const) {
    test(`${field} filters support one, many, and empty IDs`, async () => {
      const { metrics, rows, emailIds, domainIds, broadcastIds, foreignEmailId, foreignDomainId } = await metricsFixture();
      const ids = { email_id: emailIds, domain_id: domainIds, broadcast_id: broadcastIds }[field];
      const matching = (selected: string[]) =>
        rows.filter((row) => {
          if (field === "email_id") return selected.includes(row.id);
          if (field === "domain_id") return selected.includes(row.domainId);
          return row.tags.some((tag) => tag.name === "broadcast_id" && selected.includes(tag.value));
        });
      const missing = randomUUID();
      const cases: Array<[string, unknown, string[]]> = [
        ["one ID", ids[0], [ids[0]]],
        ["comma-separated IDs", `${ids[0]},${ids[1]}`, ids.slice(0, 2)],
        ["array of IDs", ids.slice(0, 2), ids.slice(0, 2)],
        ["duplicate IDs", `${ids[0]},${ids[0]}`, [ids[0]]],
        ["unknown ID", missing, []],
        ["known and unknown IDs", `${ids[0]},${missing}`, [ids[0]]],
        ["empty array", [], []],
        ["empty comma-separated list", " , ", []],
      ];
      if (field !== "broadcast_id") {
        const foreign = field === "email_id" ? foreignEmailId : foreignDomainId;
        cases.push(["foreign ID", foreign, []]);
        cases.push(["known and foreign IDs", `${ids[0]},${foreign}`, [ids[0]]]);
      }
      for (const [label, value, selected] of cases) {
        const result = await metrics({ [field]: value });
        expect({ label, totals: result.totals }).toEqual({ label, totals: expectedTotals(matching(selected)) });
        expect({ label, data: result.data }).toEqual({ label, data: [] });
      }

      const grouped = await metrics({ [field]: ids.slice(0, 2), dimensions: "period,domain" });
      const selectedRows = matching(ids.slice(0, 2));
      expect(grouped.totals).toEqual(expectedTotals(selectedRows));
      const expectedGroups = Object.fromEntries(
        ["alpha.example.net", "beta.example.net"].map((domain) => [
          domain,
          expectedTotals(selectedRows.filter((row) => row.from === `sender@${domain}`)),
        ]),
      );
      expect(
        Object.fromEntries(
          grouped.data.map((row) => [
            row.dimensions.domain,
            Object.fromEntries(row.data.map(({ metric, value }) => [metric, value])),
          ]),
        ),
      ).toEqual(expectedGroups);
    });
  }

  test("ID filters combine and unfiltered behaviour is retained", async () => {
    const { metrics, rows, emailIds, domainIds, broadcastIds } = await metricsFixture();
    for (const filters of [{}, { email_id: "", domain_id: "", broadcast_id: "" }]) {
      expect((await metrics(filters)).totals).toEqual(expectedTotals(rows));
    }
    const combined = await metrics({
      email_id: emailIds.slice(0, 3),
      domain_id: domainIds[0],
      broadcast_id: broadcastIds[0],
    });
    expect(combined.totals).toEqual(expectedTotals([rows[0]]));
    const disjoint = await metrics({ email_id: emailIds[1], domain_id: domainIds[0] });
    expect(disjoint.totals).toEqual(expectedTotals([]));
  });
});

test("period buckets follow the requested time zone and granularity", async () => {
  const { db } = local;
  const { actorUserId, orgId } = await metricsFixture();
  // 2026-10-01T15:00Z is 2026-10-02 01:00 in Sydney (UTC+10).
  const lateId = randomUUID();
  await local.seed.insert(messages).values({
    id: lateId,
    orgId,
    from: "Sender <sender@Alpha.Example.NET>",
    to: ["reader@example.net"],
    subject: "Late",
    textBody: "Late body",
    sentAt: new Date("2026-10-01T15:01:00Z"),
    createdAt: new Date("2026-10-01T15:00:00Z"),
    status: "sent",
  });
  await local.seed.insert(events).values([
    { messageId: lateId, type: "opened", createdAt: new Date("2026-10-01T15:05:00Z") },
    { messageId: lateId, type: "clicked", createdAt: new Date("2026-10-01T15:06:00Z") },
  ]);
  const run = (granularity: string, timezone: string) =>
    getEmailMetrics({
      actorUserId,
      orgId,
      environment: "test",
      query: parseMetricsQuery({
        start_date: "2026-10-01T00:00:00Z",
        end_date: "2026-10-02T00:00:00Z",
        dimensions: "period",
        granularity,
        metrics: "sent,opened,clicked",
        timezone,
      }),
    });
  const periods = (result: Awaited<ReturnType<typeof run>>) =>
    result.data.map((row) => [
      new Date(row.dimensions.period!).toISOString(),
      Object.fromEntries(row.data.map(({ metric, value }) => [metric, value])),
    ]);

  expect(periods(await run("daily", "UTC"))).toEqual([
    ["2026-10-01T00:00:00.000Z", { sent: 5, opened: 1, clicked: 1 }],
  ]);
  expect(periods(await run("daily", "Australia/Sydney"))).toEqual([
    ["2026-10-01T00:00:00.000Z", { sent: 4, opened: 0, clicked: 0 }],
    ["2026-10-02T00:00:00.000Z", { sent: 1, opened: 1, clicked: 1 }],
  ]);
  expect(periods(await run("hourly", "UTC"))).toEqual([
    ["2026-10-01T12:00:00.000Z", { sent: 4, opened: 0, clicked: 0 }],
    ["2026-10-01T15:00:00.000Z", { sent: 1, opened: 1, clicked: 1 }],
  ]);
  // 2026-10-01 is a Thursday; ISO weeks start on Monday 2026-09-28.
  expect(periods(await run("weekly", "UTC"))).toEqual([
    ["2026-09-28T00:00:00.000Z", { sent: 5, opened: 1, clicked: 1 }],
  ]);
  expect(periods(await run("monthly", "Australia/Sydney"))).toEqual([
    ["2026-10-01T00:00:00.000Z", { sent: 5, opened: 1, clicked: 1 }],
  ]);
  const totals = await run("daily", "UTC");
  expect(totals.totals).toEqual({ sent: 5, opened: 1, clicked: 1 });
});

test("sender domain matches the PostgreSQL substring pattern", () => {
  expect(senderDomain("Sender <sender@Alpha.Example.NET>")).toBe("alpha.example.net");
  expect(senderDomain("sender@beta.example.net")).toBe("beta.example.net");
  expect(senderDomain("no address")).toBeNull();
  expect(senderDomain("trailing@example.net>>")).toBeNull();
});

test("multiple events on one message do not inflate sent or failed counts", async () => {
  const { actorUserId, orgId, rows } = await metricsFixture();
  const sentMsgId = rows[0].id;
  const failedMsgId = rows[1].id;
  await local.seed.insert(events).values([
    { messageId: sentMsgId, type: "delivered", createdAt: new Date("2026-10-01T12:02:00Z") },
    { messageId: sentMsgId, type: "delivered", createdAt: new Date("2026-10-01T12:03:00Z") },
    { messageId: sentMsgId, type: "bounced", createdAt: new Date("2026-10-01T12:04:00Z") },
    { messageId: sentMsgId, type: "bounced", createdAt: new Date("2026-10-01T12:05:00Z") },
    { messageId: sentMsgId, type: "complained", createdAt: new Date("2026-10-01T12:06:00Z") },
    { messageId: sentMsgId, type: "complained", createdAt: new Date("2026-10-01T12:07:00Z") },
    { messageId: sentMsgId, type: "opened", createdAt: new Date("2026-10-01T12:08:00Z") },
    { messageId: sentMsgId, type: "clicked", createdAt: new Date("2026-10-01T12:09:00Z") },
    { messageId: failedMsgId, type: "bounced", createdAt: new Date("2026-10-01T12:04:00Z") },
    { messageId: failedMsgId, type: "bounced", createdAt: new Date("2026-10-01T12:05:00Z") },
    { messageId: failedMsgId, type: "bounced", createdAt: new Date("2026-10-01T12:06:00Z") },
  ]);

  const result = await getEmailMetrics({
    actorUserId,
    orgId,
    environment: "test",
    query: parseMetricsQuery({
      start_date: "2026-10-01T00:00:00Z",
      end_date: "2026-10-02T00:00:00Z",
      metrics: "sent,failed,delivered,bounced,complained,opened,clicked",
    }),
  });
  expect(result.totals).toEqual({
    bounced: 2,
    clicked: 1,
    complained: 1,
    delivered: 1,
    failed: 1,
    opened: 1,
    sent: 4,
  });
});

test("100-UUID ID filters stay within D1's 100-parameter limit and reject non-string arrays", async () => {
  const { actorUserId, broadcastIds, domainIds, emailIds, orgId } = await metricsFixture();
  const hundredEmails = [emailIds[0], ...Array.from({ length: 99 }, () => randomUUID())];
  const hundredDomains = [domainIds[0], ...Array.from({ length: 99 }, () => randomUUID())];
  const hundredBroadcasts = [broadcastIds[0], ...Array.from({ length: 99 }, () => randomUUID())];

  const result = await getEmailMetrics({
    actorUserId,
    orgId,
    environment: "test",
    query: parseMetricsQuery({
      broadcast_id: hundredBroadcasts,
      domain_id: hundredDomains,
      email_id: hundredEmails,
      end_date: "2026-10-02T00:00:00Z",
      metrics: "sent,failed",
      start_date: "2026-10-01T00:00:00Z",
    }),
  });
  expect(result.totals).toEqual({ failed: 0, sent: 1 });

  expect(() => parseMetricsQuery({ email_id: [123] })).toThrow("VALIDATION_ERROR");
  expect(() => parseMetricsQuery({ metrics: [123] })).toThrow("VALIDATION_ERROR");
  expect(() => parseMetricsQuery({ start_date: "2026-02-30" })).toThrow("VALIDATION_ERROR");
  expect(() => parseMetricsQuery({ end_date: "2026-02-30T10:00:00Z" })).toThrow("VALIDATION_ERROR");
  expect(() => parseMetricsQuery({ timezone: " UTC " })).toThrow("VALIDATION_ERROR");
  expect(() =>
    parseMetricsQuery({ metrics: Array.from({ length: 101 }, () => "sent").join(",") }),
  ).toThrow("VALIDATION_ERROR");
  expect(() => parseMetricsQuery({ start_date: "2026-10-01\n" })).toThrow("VALIDATION_ERROR");
  expect(() => parseMetricsQuery({ metrics: "sent\t" })).toThrow("VALIDATION_ERROR");
  expect(() => parseMetricsQuery({ email_id: `${emailIds[0]}\n` })).toThrow("VALIDATION_ERROR");
  expect(() => parseMetricsQuery({ metrics: ",".repeat(9_000) })).toThrow("VALIDATION_ERROR");
  expect(() => parseMetricsQuery({ email_id: ",".repeat(17_000) })).toThrow("VALIDATION_ERROR");
  expect(() =>
    parseMetricsQuery({ email_id: Array.from({ length: 201 }, () => "") }),
  ).toThrow("VALIDATION_ERROR");
  try {
    parseMetricsQuery({ metrics: "x".repeat(120) });
    throw new Error("expected parseMetricsQuery to reject unknown metric");
  } catch (error) {
    const err = error as { code?: string; issues?: { message: string }[] };
    expect(err.code).toBe("VALIDATION_ERROR");
    expect(err.issues?.[0]?.message.length).toBeLessThan(80);
    expect(err.issues?.[0]?.message).toContain("...");
  }
  expect(parseMetricsQuery({ start_date: "2026-10-01", end_date: "2026-10-02" }).startDate.toISOString()).toBe(
    "2026-10-01T00:00:00.000Z",
  );

  // messageApiServices.metrics authorizes org membership before validating query params.
  await expect(
    messageApiServices.metrics(
      {
        actorUserId: randomUUID(),
        apiKeyId: randomUUID(),
        environment: "test",
        orgId,
        scopes: null,
      },
      { granularity: "bogus" },
    ),
  ).rejects.toMatchObject({ code: "MEMBERSHIP_REQUIRED" });
});

test("calendar dates cover whole days in the requested time zone", () => {
  const range = (query: Record<string, string>) => {
    const { endDate, startDate } = parseMetricsQuery(query);
    return [startDate.toISOString(), endDate.toISOString()];
  };
  expect(range({ end_date: "2026-10-02", start_date: "2026-10-01" })).toEqual([
    "2026-10-01T00:00:00.000Z",
    "2026-10-02T23:59:59.999Z",
  ]);
  expect(range({ end_date: "2026-10-02", start_date: "2026-10-02" })).toEqual([
    "2026-10-02T00:00:00.000Z",
    "2026-10-02T23:59:59.999Z",
  ]);
  // Sydney's clocks go forward on 4 October: a 23-hour day.
  expect(
    range({ end_date: "2026-10-04", start_date: "2026-10-04", timezone: "Australia/Sydney" }),
  ).toEqual(["2026-10-03T14:00:00.000Z", "2026-10-04T12:59:59.999Z"]);
  // Midnight does not exist here on the day the clocks go forward.
  expect(
    range({ end_date: "2026-09-06", start_date: "2026-09-06", timezone: "America/Santiago" }),
  ).toEqual(["2026-09-06T04:00:00.000Z", "2026-09-07T02:59:59.999Z"]);
  expect(range({ end_date: "2026-10-07", timezone: "US/Pacific" })).toEqual([
    "2026-10-01T07:00:00.000Z",
    "2026-10-08T06:59:59.999Z",
  ]);
  expect(range({ end_date: "2026-10-07T12:00:00Z" })).toEqual([
    "2026-10-01T12:00:00.000Z",
    "2026-10-07T12:00:00.000Z",
  ]);
});

test("metrics match a plain count over random mail", async () => {
  const fixture = await metricsFixture();
  const statuses = ["queued", "sending", "sent", "sent", "sent", "failed", "cancelled"] as const;
  const eventTypes = ["delivered", "opened", "clicked", "bounced", "complained"] as const;
  const zone = "Australia/Sydney";
  let seed = 7;
  const pick = (below: number) => {
    seed = (seed * 48271) % 2147483647;
    return seed % below;
  };
  // Three days either side of the change to daylight saving on 4 October.
  const base = Date.parse("2026-10-01T00:00:00Z");
  const mail = Array.from({ length: 400 }, () => ({
    createdAt: new Date(base + pick(7 * 24 * 60) * 60_000),
    domain: ["alpha.example.net", "BETA.example.net"][pick(2)],
    events: eventTypes.filter(() => pick(3) === 0),
    id: randomUUID(),
    status: statuses[pick(statuses.length)],
  }));
  await local.seed.insert(messages).values(
    mail.map((message) => ({
      createdAt: message.createdAt,
      ...{
        cancelled: { cancelledAt: message.createdAt },
        failed: { failedAt: message.createdAt, failureReason: "Rejected" },
        queued: {},
        sending: {
          attemptCount: 1,
          lastAttemptAt: message.createdAt,
          leaseExpiresAt: message.createdAt,
          workerId: "worker",
        },
        sent: { sentAt: message.createdAt },
      }[message.status],
      from: `News <news@${message.domain}>`,
      id: message.id,
      orgId: fixture.orgId,
      status: message.status,
      subject: "Random",
      textBody: "Random",
      to: ["reader@example.net"],
    })) as never,
  );
  await local.seed.insert(events).values(
    mail.flatMap((message) =>
      message.events.map((type, sequence) => ({ messageId: message.id, sequence, type })),
    ) as never,
  );

  const localDay = (date: Date) => date.toLocaleDateString("en-CA", { timeZone: zone });
  const ids = mail.map((message) => message.id);
  const counted = mail.filter(
    (message) =>
      !["queued", "cancelled"].includes(message.status) &&
      localDay(message.createdAt) >= "2026-10-03" &&
      localDay(message.createdAt) <= "2026-10-05",
  );
  const count = (rows: typeof mail) => ({
    ...Object.fromEntries(
      eventTypes.map((type) => [type, rows.filter((row) => row.events.includes(type)).length]),
    ),
    failed: rows.filter((row) => row.status === "failed").length,
    sent: rows.length,
  });

  const totals: Record<string, number> = {};
  const byDay = new Map<string, Record<string, number>>();
  for (let start = 0; start < ids.length; start += 100) {
    const result = await fixture.metrics({
      dimensions: "period,domain",
      email_id: ids.slice(start, start + 100).join(","),
      end_date: "2026-10-05",
      metrics: undefined,
      start_date: "2026-10-03",
      timezone: zone,
    });
    for (const [metric, value] of Object.entries(result.totals)) {
      totals[metric] = (totals[metric] ?? 0) + value;
    }
    for (const row of result.data) {
      const day = new Date(row.dimensions.period!).toISOString().slice(0, 10);
      const key = `${day} ${row.dimensions.domain}`;
      const entry = byDay.get(key) ?? {};
      for (const { metric, value } of row.data) entry[metric] = (entry[metric] ?? 0) + value;
      byDay.set(key, entry);
    }
  }
  expect(counted.length).toBeGreaterThan(50);
  expect(totals).toEqual(count(counted));
  expect(byDay.size).toBe(6);
  for (const [key, entry] of byDay) {
    expect(entry, key).toEqual(
      count(
        counted.filter(
          (message) => key === `${localDay(message.createdAt)} ${message.domain.toLowerCase()}`,
        ),
      ),
    );
  }
});
