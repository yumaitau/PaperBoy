import type { ApiKeyEnvironment } from "@/lib/api-key-crypto";
import { sql, type SQL } from "drizzle-orm";
import { db } from "@/db";
import { messages, orgMembers } from "@/db/schema";
import { and, eq, inArray } from "drizzle-orm";
import {
  isOrgRole,
  requirePermission,
} from "@/lib/authorization";

export const EMAIL_METRICS = [
  "sent",
  "delivered",
  "bounced",
  "complained",
  "opened",
  "clicked",
  "failed",
] as const;

export type EmailMetric = (typeof EMAIL_METRICS)[number];

export const METRIC_DIMENSIONS = ["period", "domain", "email", "broadcast"] as const;

export type MetricDimension = (typeof METRIC_DIMENSIONS)[number];

export const METRIC_GRANULARITIES = ["hourly", "daily", "weekly", "monthly"] as const;

export type MetricGranularity = (typeof METRIC_GRANULARITIES)[number];

export class EmailMetricsError extends Error {
  constructor(
    readonly code: "MEMBERSHIP_REQUIRED" | "VALIDATION_ERROR",
    readonly issues: { field: string; message: string }[] = [],
  ) {
    super(code);
    this.name = "EmailMetricsError";
  }
}

export type MetricsRow = {
  data: { metric: string; value: number }[];
  dimensions: Record<string, string | null>;
};

export type EmailMetricsResult = {
  endDate: Date;
  granularity: MetricGranularity;
  startDate: Date;
  timezone: string;
  totals: Record<string, number>;
};

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function parseDate(value: unknown, field: string): Date | null {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string") {
    throw new EmailMetricsError("VALIDATION_ERROR", [
      { field, message: "Use an ISO 8601 date or datetime." },
    ]);
  }

  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw new EmailMetricsError("VALIDATION_ERROR", [
      { field, message: "Use an ISO 8601 date or datetime." },
    ]);
  }

  return date;
}

function parseList(
  value: unknown,
  field: string,
  allowed: readonly string[],
): string[] | null {
  if (value === undefined || value === null || value === "") return null;

  const items =
    typeof value === "string"
      ? value.split(",").map((entry) => entry.trim()).filter(Boolean)
      : Array.isArray(value)
        ? value.flatMap((entry) =>
            typeof entry === "string"
              ? entry.split(",").map((part) => part.trim()).filter(Boolean)
              : [],
          )
        : null;

  if (!items) {
    throw new EmailMetricsError("VALIDATION_ERROR", [
      { field, message: "Use a comma-separated list." },
    ]);
  }

  const unknown = items.filter((item) => !allowed.includes(item));
  if (unknown.length > 0) {
    throw new EmailMetricsError("VALIDATION_ERROR", [
      { field, message: `Unknown values: ${unknown.join(", ")}.` },
    ]);
  }

  return [...new Set(items)];
}

function parseUuidList(value: unknown, field: string, max = 100): string[] | null {
  if (value === undefined || value === null || value === "") return null;

  const items =
    typeof value === "string"
      ? value.split(",").map((entry) => entry.trim()).filter(Boolean)
      : Array.isArray(value)
        ? value.filter((entry): entry is string => typeof entry === "string")
        : null;

  if (!items) {
    throw new EmailMetricsError("VALIDATION_ERROR", [
      { field, message: "Use a comma-separated list." },
    ]);
  }

  if (items.length > max) {
    throw new EmailMetricsError("VALIDATION_ERROR", [
      { field, message: `Provide at most ${max} IDs.` },
    ]);
  }

  const invalid = items.filter((item) => !UUID_PATTERN.test(item));
  if (invalid.length > 0) {
    throw new EmailMetricsError("VALIDATION_ERROR", [
      { field, message: "Each ID must be a valid UUID." },
    ]);
  }

  return [...new Set(items)];
}

export type MetricsQuery = {
  broadcastIds: string[] | null;
  dimensions: MetricDimension[];
  domainIds: string[] | null;
  emailIds: string[] | null;
  endDate: Date;
  granularity: MetricGranularity;
  metrics: EmailMetric[];
  startDate: Date;
  timezone: string;
};

export function parseMetricsQuery(value: {
  broadcast_id?: unknown;
  dimensions?: unknown;
  domain_id?: unknown;
  email_id?: unknown;
  end_date?: unknown;
  granularity?: unknown;
  metrics?: unknown;
  start_date?: unknown;
  timezone?: unknown;
}): MetricsQuery {
  const now = new Date();
  const endDate = parseDate(value.end_date, "end_date") ?? now;
  const defaultStart = new Date(endDate.getTime() - 6 * 24 * 60 * 60 * 1000);
  const startDate = parseDate(value.start_date, "start_date") ?? defaultStart;

  if (startDate > endDate) {
    throw new EmailMetricsError("VALIDATION_ERROR", [
      { field: "start_date", message: "Start date must be on or before end date." },
    ]);
  }

  const granularity =
    value.granularity === undefined ||
    value.granularity === null ||
    value.granularity === ""
      ? "daily"
      : value.granularity;

  if (
    typeof granularity !== "string" ||
    !(METRIC_GRANULARITIES as readonly string[]).includes(granularity)
  ) {
    throw new EmailMetricsError("VALIDATION_ERROR", [
      { field: "granularity", message: "Use hourly, daily, weekly, or monthly." },
    ]);
  }

  const timezone =
    value.timezone === undefined || value.timezone === null || value.timezone === ""
      ? "UTC"
      : value.timezone;

  if (typeof timezone !== "string") {
    throw new EmailMetricsError("VALIDATION_ERROR", [
      { field: "timezone", message: "Use an IANA timezone name." },
    ]);
  }

  try {
    Intl.DateTimeFormat(undefined, { timeZone: timezone });
  } catch {
    throw new EmailMetricsError("VALIDATION_ERROR", [
      { field: "timezone", message: "Use an IANA timezone name." },
    ]);
  }

  const metrics =
    parseList(value.metrics, "metrics", EMAIL_METRICS) ?? [...EMAIL_METRICS];
  const dimensions =
    (parseList(value.dimensions, "dimensions", METRIC_DIMENSIONS) ??
      []) as MetricDimension[];

  if (dimensions.includes("email") && dimensions.includes("broadcast")) {
    throw new EmailMetricsError("VALIDATION_ERROR", [
      {
        field: "dimensions",
        message: "Email and broadcast cannot be combined.",
      },
    ]);
  }

  const emailIds = parseUuidList(value.email_id, "email_id");
  const broadcastIds = parseUuidList(value.broadcast_id, "broadcast_id");
  const domainIds = parseUuidList(value.domain_id, "domain_id");

  if (emailIds && broadcastIds && dimensions.includes("broadcast")) {
    throw new EmailMetricsError("VALIDATION_ERROR", [
      {
        field: "email_id",
        message: "Email IDs cannot be combined with the broadcast dimension.",
      },
    ]);
  }

  if (broadcastIds && dimensions.includes("email")) {
    throw new EmailMetricsError("VALIDATION_ERROR", [
      {
        field: "broadcast_id",
        message: "Broadcast IDs cannot be combined with the email dimension.",
      },
    ]);
  }

  return {
    broadcastIds,
    dimensions,
    domainIds,
    emailIds,
    endDate,
    granularity: granularity as MetricGranularity,
    metrics: metrics as EmailMetric[],
    startDate,
    timezone,
  };
}

export async function getEmailMetrics(input: {
  actorUserId: string | null;
  environment: ApiKeyEnvironment;
  orgId: string;
  query: MetricsQuery;
}): Promise<EmailMetricsResult & { data: MetricsRow[] }> {
  if (!input.actorUserId) {
    throw new EmailMetricsError("MEMBERSHIP_REQUIRED");
  }

  const [membership] = await db
    .select({ role: orgMembers.role })
    .from(orgMembers)
    .where(
      and(
        eq(orgMembers.orgId, input.orgId),
        eq(orgMembers.userId, input.actorUserId),
      ),
    )
    .limit(1);

  if (!membership || !isOrgRole(membership.role)) {
    throw new EmailMetricsError("MEMBERSHIP_REQUIRED");
  }

  requirePermission(membership.role, "emails.metrics");

  const { query } = input;

  const conditions = [
    sql`"messages"."org_id" = ${input.orgId}`,
    sql`"messages"."environment" = ${input.environment}`,
    sql`"messages"."created_at" >= ${query.startDate.getTime()}`,
    sql`"messages"."created_at" <= ${query.endDate.getTime()}`,
  ];

  if (query.emailIds) {
    conditions.push(inArray(messages.id, query.emailIds));
  }

  if (query.domainIds) {
    conditions.push(inArray(messages.domainId, query.domainIds));
  }

  if (query.broadcastIds) {
    conditions.push(sql`EXISTS (
      SELECT 1 FROM json_each("messages"."tags") AS tag
      WHERE json_extract(tag.value, '$.name') = 'broadcast_id'
        AND ${inArray(sql`json_extract(tag.value, '$.value')`, query.broadcastIds)}
    )`);
  }

  const where = sql.join(conditions, sql` AND `);
  const broadcastExpr = sql`(
    SELECT json_extract(tag.value, '$.value') FROM json_each("messages"."tags") AS tag
    WHERE json_extract(tag.value, '$.name') = 'broadcast_id' LIMIT 1
  )`;

  const groupColumns: MetricDimension[] = [];
  if (query.dimensions.includes("period")) groupColumns.push("period");
  if (query.dimensions.includes("domain")) groupColumns.push("domain");
  if (query.dimensions.includes("email")) groupColumns.push("email");
  if (query.dimensions.includes("broadcast")) groupColumns.push("broadcast");

  // SQLite has no time zones or regex, so SQL groups by raw keys (a 15-minute
  // UTC slot, the From header) and JS maps them to the local period and sender
  // domain below. Every message lands in exactly one raw group, so merging
  // raw groups by their mapped key sums the counts exactly.
  const rawKeys: Array<{ alias: string; expr: SQL }> = [];
  if (groupColumns.includes("period")) {
    rawKeys.push({
      alias: "period_slot",
      expr: sql`cast("messages"."created_at" / ${PERIOD_SLOT_MS} as integer)`,
    });
  }
  if (groupColumns.includes("domain")) {
    rawKeys.push({ alias: "sender", expr: sql`"messages"."from"` });
  }
  if (groupColumns.includes("email")) {
    rawKeys.push({ alias: "email", expr: sql`"messages"."id"` });
  }
  if (groupColumns.includes("broadcast")) {
    rawKeys.push({ alias: "broadcast", expr: broadcastExpr });
  }

  const selects = [
    ...rawKeys.map(({ alias, expr }) => sql`(${expr}) AS ${sql.raw(`"${alias}"`)}`),
    sql`count(*) AS "sent"`,
    sql`sum(CASE WHEN "messages"."status" = 'failed' THEN 1 ELSE 0 END) AS "failed"`,
    sql`count(DISTINCT "open_events"."message_id") AS "opened"`,
    sql`count(DISTINCT "click_events"."message_id") AS "clicked"`,
    sql`count(DISTINCT "delivered_events"."message_id") AS "delivered"`,
    sql`count(DISTINCT "bounce_events"."message_id") AS "bounced"`,
    sql`count(DISTINCT "complaint_events"."message_id") AS "complained"`,
  ];

  const groupBy =
    rawKeys.length > 0
      ? sql`GROUP BY ${sql.join(
          rawKeys.map(({ alias }) => sql.raw(`"${alias}"`)),
          sql`, `,
        )}`
      : sql``;

  // `values()` returns positional rows on both D1 and the local driver
  // (`all()` on raw SQL returns objects on D1 but arrays locally).
  const valueRows = await db.values<Array<string | number | null>>(sql`
    SELECT ${sql.join(selects, sql`, `)}
    FROM "messages"
    LEFT JOIN "events" AS "open_events"
      ON "open_events"."message_id" = "messages"."id" AND "open_events"."type" = 'opened'
    LEFT JOIN "events" AS "click_events"
      ON "click_events"."message_id" = "messages"."id" AND "click_events"."type" = 'clicked'
    LEFT JOIN "events" AS "delivered_events"
      ON "delivered_events"."message_id" = "messages"."id" AND "delivered_events"."type" = 'delivered'
    LEFT JOIN "events" AS "bounce_events"
      ON "bounce_events"."message_id" = "messages"."id" AND "bounce_events"."type" = 'bounced'
    LEFT JOIN "events" AS "complaint_events"
      ON "complaint_events"."message_id" = "messages"."id" AND "complaint_events"."type" = 'complained'
    WHERE ${where}
    ${groupBy}
  `);
  const columnNames = [...rawKeys.map(({ alias }) => alias), ...METRIC_COLUMNS];
  const rawRows = valueRows.map((values) =>
    Object.fromEntries(columnNames.map((name, index) => [name, values[index] ?? null])),
  );

  const rows = mergeMetricGroups(rawRows, groupColumns, query);

  const totals: Record<string, number> = {};
  for (const metric of query.metrics) {
    totals[metric] = 0;
  }

  const data: MetricsRow[] = rows.map((row) => {
    const values = query.metrics.map((metric) => {
      const value = row.counts[metric];
      totals[metric] += value;
      return { metric, value };
    });

    return {
      data: values,
      dimensions: Object.fromEntries(
        groupColumns.map((column) => [column, row.dimensions[column]]),
      ),
    };
  });

  return {
    data: query.dimensions.length > 0 ? data : [],
    endDate: query.endDate,
    granularity: query.granularity,
    startDate: query.startDate,
    timezone: query.timezone,
    totals,
  };
}

/** Raw period grouping slot. Every current IANA offset is a multiple of 15 minutes. */
const PERIOD_SLOT_MS = 15 * 60 * 1000;
/** Aggregate columns, in SELECT order after the raw grouping keys. */
const METRIC_COLUMNS = [
  "sent",
  "failed",
  "opened",
  "clicked",
  "delivered",
  "bounced",
  "complained",
] as const;
const METRICS_ROW_LIMIT = 10000;

type MergedMetricGroup = {
  counts: Record<EmailMetric, number>;
  dimensions: Record<string, string | null>;
  sortKeys: Array<number | string | null>;
};

/** Wall-clock parts of an instant in a time zone. */
function zonedParts(instant: number, timeZone: string) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      day: "numeric",
      hour: "numeric",
      hourCycle: "h23",
      minute: "numeric",
      month: "numeric",
      second: "numeric",
      timeZone,
      year: "numeric",
    })
      .formatToParts(new Date(instant))
      .filter((part) => part.type !== "literal")
      .map((part) => [part.type, Number(part.value)]),
  ) as Record<"day" | "hour" | "minute" | "month" | "second" | "year", number>;
  return parts;
}

/**
 * Start of the local period containing `instant`, as the wall-clock time
 * encoded in UTC milliseconds (PostgreSQL `date_trunc(unit, ts AT TIME ZONE tz)`,
 * a timestamp without time zone). Weeks start on Monday, as in PostgreSQL.
 */
function localPeriodStart(
  instant: number,
  timeZone: string,
  granularity: MetricGranularity,
): number {
  const p = zonedParts(instant, timeZone);
  switch (granularity) {
    case "hourly":
      return Date.UTC(p.year, p.month - 1, p.day, p.hour);
    case "weekly": {
      const day = Date.UTC(p.year, p.month - 1, p.day);
      const mondayOffset = (new Date(day).getUTCDay() + 6) % 7;
      return day - mondayOffset * 24 * 60 * 60 * 1000;
    }
    case "monthly":
      return Date.UTC(p.year, p.month - 1, 1);
    default:
      return Date.UTC(p.year, p.month - 1, p.day);
  }
}

/**
 * Lower-cased domain after the last "@" of a From header, allowing one trailing
 * ">" (PostgreSQL `lower(substring(from from '@([^@>]+)>?$'))`), else null.
 */
export function senderDomain(from: string): string | null {
  const match = /@([^@>]+)>?$/.exec(from);
  return match ? match[1].toLowerCase() : null;
}

function compareNullsLast(a: number | string | null, b: number | string | null): number {
  if (a === b) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return a < b ? -1 : 1;
}

/**
 * Map raw SQL groups to the requested dimensions, merge groups that map to the
 * same key, and order them like PostgreSQL `ORDER BY <dimensions>` (ascending,
 * NULLs last), keeping at most 10,000 rows.
 */
function mergeMetricGroups(
  rawRows: Record<string, string | number | null>[],
  groupColumns: MetricDimension[],
  query: MetricsQuery,
): MergedMetricGroup[] {
  const groups = new Map<string, MergedMetricGroup>();
  const periodLabels = new Map<number, { label: string; start: number }>();

  for (const raw of rawRows) {
    const dimensions: Record<string, string | null> = {};
    const sortKeys: Array<number | string | null> = [];
    for (const column of groupColumns) {
      if (column === "period") {
        const slot = Number(raw.period_slot);
        let period = periodLabels.get(slot);
        if (!period) {
          const start = localPeriodStart(slot * PERIOD_SLOT_MS, query.timezone, query.granularity);
          // Matches how the PostgreSQL driver surfaced the timestamp (a Date
          // stringified on a UTC host).
          period = { label: String(new Date(start)), start };
          periodLabels.set(slot, period);
        }
        dimensions.period = period.label;
        sortKeys.push(period.start);
      } else if (column === "domain") {
        const domain = raw.sender == null ? null : senderDomain(String(raw.sender));
        dimensions.domain = domain;
        sortKeys.push(domain);
      } else {
        const value = raw[column] == null ? null : String(raw[column]);
        dimensions[column] = value;
        sortKeys.push(value);
      }
    }
    const key = JSON.stringify(sortKeys);
    let group = groups.get(key);
    if (!group) {
      group = {
        counts: Object.fromEntries(EMAIL_METRICS.map((metric) => [metric, 0])) as Record<
          EmailMetric,
          number
        >,
        dimensions,
        sortKeys,
      };
      groups.set(key, group);
    }
    for (const metric of EMAIL_METRICS) {
      group.counts[metric] += Number(raw[metric] ?? 0);
    }
  }

  return [...groups.values()]
    .sort((a, b) => {
      for (let index = 0; index < a.sortKeys.length; index += 1) {
        const order = compareNullsLast(a.sortKeys[index], b.sortKeys[index]);
        if (order !== 0) return order;
      }
      return 0;
    })
    .slice(0, METRICS_ROW_LIMIT);
}
