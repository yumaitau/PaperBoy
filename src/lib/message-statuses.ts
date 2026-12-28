import { and, asc, count, desc, eq, gte, lt, or, sql } from "drizzle-orm";
import { db } from "@/db";
import { events, messages, orgMembers } from "@/db/schema";
import {
  isOrgRole,
  requirePermission,
} from "@/lib/authorization";
import {
  MessageStatusError,
  parseMessageLogQuery,
  type MessageDeliveryStatusFilters,
  type MessageDeliveryCounts,
  type MessageDeliveryOverviewRecord,
  type MessageDeliveryStatusRecord,
  type MessageLogOrder,
  type MessageLogSort,
} from "@/lib/message-status-core";
import { isOutboundProvider } from "@/lib/outbound-provider-core";
import { containsInsensitive } from "@/lib/postgres-search";

export type {
  MessageDeliveryCounts,
  MessageDeliveryOverviewRecord,
  MessageDeliveryStatusRecord,
} from "@/lib/message-status-core";

export const MESSAGE_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export const statusSelection = {
  attemptCount: messages.attemptCount,
  createdAt: messages.createdAt,
  deliveryMode: messages.deliveryMode,
  domainId: messages.domainId,
  environment: messages.environment,
  failedAt: messages.failedAt,
  failureReason: messages.failureReason,
  id: messages.id,
  lastAttemptAt: messages.lastAttemptAt,
  lastErrorCode: messages.lastErrorCode,
  leaseExpiresAt: messages.leaseExpiresAt,
  nextAttemptAt: messages.nextAttemptAt,
  outboundProvider: messages.outboundProvider,
  providerMessageId: messages.providerMessageId,
  scheduledAt: messages.scheduledAt,
  cancelledAt: messages.cancelledAt,
  sentAt: messages.sentAt,
  status: messages.status,
  updatedAt: messages.updatedAt,
};

const overviewSelection = {
  ...statusSelection,
  // "complained" sorts after "bounced", so the more serious one wins.
  feedback: sql<"bounced" | "complained" | null>`(
    select max("events"."type") from ${events}
    where "events"."message_id" = "messages"."id"
      and "events"."type" in ('bounced', 'complained')
  )`.as("feedback"),
  from: messages.from,
  subject: messages.subject,
  to: messages.to,
};

type StatusRow = Pick<
  typeof messages.$inferSelect,
  | "attemptCount"
  | "createdAt"
  | "deliveryMode"
  | "domainId"
  | "environment"
  | "failedAt"
  | "failureReason"
  | "id"
  | "lastAttemptAt"
  | "lastErrorCode"
  | "leaseExpiresAt"
  | "nextAttemptAt"
  | "outboundProvider"
  | "providerMessageId"
  | "scheduledAt"
  | "cancelledAt"
  | "sentAt"
  | "status"
  | "updatedAt"
>;

type OverviewRow = StatusRow &
  Pick<typeof messages.$inferSelect, "from" | "subject" | "to"> &
  Pick<MessageDeliveryOverviewRecord, "feedback">;

export function messageReadMembershipQuery(input: {
  actorUserId: string;
  orgId: string;
}) {
  return db
    .select({ role: orgMembers.role })
    .from(orgMembers)
    .where(
      and(
        eq(orgMembers.orgId, input.orgId),
        eq(orgMembers.userId, input.actorUserId),
      ),
    )
    .limit(1);
}

export function assertMessageRead(
  membership: { role: string } | undefined,
): void {
  if (!membership || !isOrgRole(membership.role)) {
    throw new MessageStatusError("MEMBERSHIP_REQUIRED");
  }

  requirePermission(membership.role, "messages.read");
}

export async function requireMessageRead(input: {
  actorUserId: string | null;
  orgId: string;
}): Promise<void> {
  if (!input.actorUserId) {
    throw new MessageStatusError("MEMBERSHIP_REQUIRED");
  }

  const [membership] = await messageReadMembershipQuery({
    actorUserId: input.actorUserId,
    orgId: input.orgId,
  });
  assertMessageRead(membership);
}

function overviewFromRow(row: OverviewRow): MessageDeliveryOverviewRecord {
  return {
    ...recordFromRow(row),
    feedback: row.feedback,
    from: row.from,
    subject: row.subject,
    to: Array.isArray(row.to) ? row.to.map(String) : [],
  };
}

export function statusRecordFromRow(row: StatusRow): MessageDeliveryStatusRecord {
  return recordFromRow(row);
}

function recordFromRow(row: StatusRow): MessageDeliveryStatusRecord {
  return {
    attemptCount: row.attemptCount,
    createdAt: row.createdAt,
    deliveryMode: row.deliveryMode,
    domainId: row.domainId,
    environment: row.environment === "live" ? "live" : "test",
    failedAt: row.failedAt,
    failureReason: row.failureReason,
    id: row.id,
    lastAttemptAt: row.lastAttemptAt,
    lastErrorCode: row.lastErrorCode,
    leaseExpiresAt: row.leaseExpiresAt,
    nextAttemptAt: row.status === "queued" ? row.nextAttemptAt : null,
    provider: isOutboundProvider(row.outboundProvider)
      ? row.outboundProvider
      : "test-sink",
    providerMessageId: row.providerMessageId,
    scheduledAt: row.scheduledAt,
    cancelledAt: row.cancelledAt,
    sentAt: row.sentAt,
    status: row.status,
    updatedAt: row.updatedAt,
  };
}

function boundedLimit(limit: number | undefined): number {
  return Number.isSafeInteger(limit) && limit !== undefined
    ? Math.max(1, Math.min(limit, 100))
    : 50;
}

/**
 * Build tenant-scoped SQL predicates with optional environment/status/domain and
 * a half-open creation-time range. Search matches subject, sender, To/CC/BCC,
 * and tag JSON case-insensitively, escaping user LIKE wildcards. Callers must
 * authorize message reads before executing the resulting query.
 */
function messageFilters(
  orgId: string,
  environment?: "live" | "test",
  filters: MessageDeliveryStatusFilters = {},
) {
  const query = parseMessageLogQuery(filters.query);
  const createdAtFrom =
    filters.createdAtFrom && Number.isFinite(filters.createdAtFrom.getTime())
      ? filters.createdAtFrom
      : undefined;
  const createdAtBefore =
    filters.createdAtBefore && Number.isFinite(filters.createdAtBefore.getTime())
      ? filters.createdAtBefore
      : undefined;

  return and(
    eq(messages.orgId, orgId),
    environment ? eq(messages.environment, environment) : undefined,
    filters.status ? eq(messages.status, filters.status) : undefined,
    filters.domainId ? eq(messages.domainId, filters.domainId) : undefined,
    createdAtFrom ? gte(messages.createdAt, createdAtFrom) : undefined,
    createdAtBefore ? lt(messages.createdAt, createdAtBefore) : undefined,
    query
      ? or(
          containsInsensitive(messages.subject, query),
          containsInsensitive(messages.from, query),
          containsInsensitive(messages.to, query),
          containsInsensitive(messages.cc, query),
          containsInsensitive(messages.bcc, query),
          sql`exists (select 1 from json_each(${messages.tags}) as tag where ${or(
            containsInsensitive(sql`json_extract(tag.value, '$.name')`, query),
            containsInsensitive(sql`json_extract(tag.value, '$.value')`, query),
          )})`,
        )
      : undefined,
  );
}

function orderColumns(
  sort: MessageLogSort | undefined,
  order: MessageLogOrder | undefined,
) {
  const direction = order === "asc" ? asc : desc;
  switch (sort) {
    case "status":
      return [
        direction(messages.status),
        desc(messages.createdAt),
        desc(messages.id),
      ];
    case "subject":
      return [
        direction(messages.subject),
        desc(messages.createdAt),
        desc(messages.id),
      ];
    case "attempts":
      return [
        direction(messages.attemptCount),
        desc(messages.createdAt),
        desc(messages.id),
      ];
    default:
      return [direction(messages.createdAt), direction(messages.id)];
  }
}

function boundedOffset(offset: number | undefined): number {
  return Number.isSafeInteger(offset) && offset !== undefined && offset >= 0
    ? Math.min(offset, 10_000_000)
    : 0;
}

function listRowsQuery(
  orgId: string,
  limit?: number,
  environment?: "live" | "test",
  filters: MessageDeliveryStatusFilters = {},
) {
  return db
    .select(statusSelection)
    .from(messages)
    .where(messageFilters(orgId, environment, filters))
    .orderBy(desc(messages.createdAt), desc(messages.id))
    .limit(boundedLimit(limit));
}

function overviewRowsQuery(
  orgId: string,
  limit?: number,
  filters: MessageDeliveryStatusFilters & {
    environment?: "live" | "test";
    offset?: number;
    sort?: MessageLogSort;
    sortDirection?: MessageLogOrder;
  } = {},
) {
  return db
    .select(overviewSelection)
    .from(messages)
    .where(messageFilters(orgId, filters.environment, filters))
    .orderBy(...orderColumns(filters.sort, filters.sortDirection))
    .limit(boundedLimit(limit))
    .offset(boundedOffset(filters.offset));
}

function matchingCountQuery(
  orgId: string,
  filters: MessageDeliveryStatusFilters & {
    environment?: "live" | "test";
  } = {},
) {
  return db
    .select({ count: count() })
    .from(messages)
    .where(messageFilters(orgId, filters.environment, filters));
}

function statusCountsQuery(orgId: string) {
  return db
    .select({ count: count(), status: messages.status })
    .from(messages)
    .where(eq(messages.orgId, orgId))
    .groupBy(messages.status);
}

export async function listMessageDeliveryStatuses(input: {
  actorUserId: string | null;
  createdAtBefore?: Date;
  createdAtFrom?: Date;
  domainId?: string;
  environment?: "live" | "test";
  limit?: number;
  orgId: string;
  status?: MessageDeliveryStatusRecord["status"];
}): Promise<MessageDeliveryStatusRecord[]> {
  if (!input.actorUserId) {
    throw new MessageStatusError("MEMBERSHIP_REQUIRED");
  }
  const [[membership], rows] = await db.batch([
    messageReadMembershipQuery({ actorUserId: input.actorUserId, orgId: input.orgId }),
    listRowsQuery(input.orgId, input.limit, input.environment, input),
  ]);
  assertMessageRead(membership);
  return rows.map(recordFromRow);
}

export async function getMessageDeliveryStatus(input: {
  actorUserId: string | null;
  environment?: "live" | "test";
  messageId: string;
  orgId: string;
}): Promise<MessageDeliveryStatusRecord> {
  if (!input.actorUserId) {
    throw new MessageStatusError("MEMBERSHIP_REQUIRED");
  }
  if (!MESSAGE_ID_PATTERN.test(input.messageId)) {
    await requireMessageRead(input);
    throw new MessageStatusError("MESSAGE_NOT_FOUND");
  }

  const [[membership], [row]] = await db.batch([
    messageReadMembershipQuery({ actorUserId: input.actorUserId, orgId: input.orgId }),
    db
      .select(statusSelection)
      .from(messages)
      .where(
        and(
          eq(messages.id, input.messageId),
          eq(messages.orgId, input.orgId),
          input.environment
            ? eq(messages.environment, input.environment)
            : undefined,
        ),
      )
      .limit(1),
  ]);
  assertMessageRead(membership);

  if (!row) {
    throw new MessageStatusError("MESSAGE_NOT_FOUND");
  }

  return recordFromRow(row);
}

export async function getMessageDeliveryOverview(input: {
  actorUserId: string | null;
  createdAtBefore?: Date;
  createdAtFrom?: Date;
  domainId?: string;
  environment?: "live" | "test";
  includeCounts?: boolean;
  limit?: number;
  offset?: number;
  orgId: string;
  query?: string;
  sort?: MessageLogSort;
  sortDirection?: MessageLogOrder;
  status?: MessageDeliveryStatusRecord["status"];
}): Promise<{
  counts: MessageDeliveryCounts;
  messages: MessageDeliveryOverviewRecord[];
  total: number;
}> {
  if (!input.actorUserId) {
    throw new MessageStatusError("MEMBERSHIP_REQUIRED");
  }
  let membership: { role: string } | undefined;
  let rows: Awaited<ReturnType<typeof overviewRowsQuery>>;
  let groupedCounts: Awaited<ReturnType<typeof statusCountsQuery>> = [];
  let totalRows: Awaited<ReturnType<typeof matchingCountQuery>>;
  if (input.includeCounts === false) {
    [[membership], rows, totalRows] = await db.batch([
      messageReadMembershipQuery({ actorUserId: input.actorUserId, orgId: input.orgId }),
      overviewRowsQuery(input.orgId, input.limit, input),
      matchingCountQuery(input.orgId, input),
    ]);
  } else {
    [[membership], rows, groupedCounts, totalRows] = await db.batch([
      messageReadMembershipQuery({ actorUserId: input.actorUserId, orgId: input.orgId }),
      overviewRowsQuery(input.orgId, input.limit, input),
      statusCountsQuery(input.orgId),
      matchingCountQuery(input.orgId, input),
    ]);
  }
  assertMessageRead(membership);
  const total = Number(totalRows[0]?.count ?? 0);
  const counts: MessageDeliveryCounts = {
    cancelled: 0,
    failed: 0,
    queued: 0,
    sending: 0,
    sent: 0,
  };

  for (const row of groupedCounts) {
    counts[row.status] = Number(row.count);
  }

  return {
    counts,
    messages: rows.map(overviewFromRow),
    total,
  };
}
