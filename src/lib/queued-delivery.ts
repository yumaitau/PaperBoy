import { and, asc, count, eq, inArray, isNull, lte, notInArray, or, sql } from "drizzle-orm";
import { db } from "@/db";
import { messages, orgMembers } from "@/db/schema";
import {
  AuthorizationError,
  isOrgRole,
  requirePermission,
  rolesWithPermission,
} from "@/lib/authorization";
import { enqueuePendingMessage } from "@/lib/job-queue";

export const QUEUED_SEND_BATCH = 25;

export type QueuedDispatchCounts = {
  dispatched: number;
  remaining: number;
};

const SEND_ROLES = rolesWithPermission("messages.send");

function membershipQuery(input: { actorUserId: string; orgId: string }) {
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

function assertCanSend(membership: { role: string } | undefined): void {
  if (!membership || !isOrgRole(membership.role)) {
    throw new AuthorizationError("messages.send");
  }
  requirePermission(membership.role, "messages.send");
}

function actorCanSendSql(input: { actorUserId: string; orgId: string }) {
  return sql`exists (
    select 1 from ${orgMembers}
    where ${orgMembers.orgId} = ${input.orgId}
      and ${orgMembers.userId} = ${input.actorUserId}
      and ${inArray(orgMembers.role, SEND_ROLES)}
  )`;
}

export async function dispatchQueuedOrganizationMessages(input: {
  actorUserId?: string;
  enqueue?: (messageId: string) => Promise<void>;
  limit?: number;
  orgId: string;
}): Promise<QueuedDispatchCounts> {
  const now = new Date();
  const limit =
    Number.isSafeInteger(input.limit) && input.limit !== undefined
      ? Math.max(1, Math.min(input.limit, QUEUED_SEND_BATCH))
      : QUEUED_SEND_BATCH;
  const dueCondition = and(
    eq(messages.orgId, input.orgId),
    eq(messages.status, "queued"),
    or(isNull(messages.scheduledAt), lte(messages.scheduledAt, now)),
  );
  const dueRowsQuery = db
    .select({ id: messages.id })
    .from(messages)
    .where(dueCondition)
    .orderBy(asc(messages.nextAttemptAt), asc(messages.createdAt), asc(messages.id))
    .limit(limit);

  const actorUserId = input.actorUserId;
  let rows: Array<{ id: string }>;
  if (actorUserId !== undefined) {
    if (!actorUserId) {
      throw new AuthorizationError("messages.send");
    }
    const [[membership], found] = await db.batch([
      membershipQuery({ actorUserId, orgId: input.orgId }),
      dueRowsQuery,
    ]);
    assertCanSend(membership);
    rows = found;
  } else {
    rows = await dueRowsQuery;
  }

  if (rows.length === 0) {
    return { dispatched: 0, remaining: 0 };
  }

  const rowIds = rows.map((row) => row.id);
  const actorGuard =
    actorUserId !== undefined
      ? actorCanSendSql({ actorUserId, orgId: input.orgId })
      : undefined;
  const updateStatement = db
    .update(messages)
    .set({ nextAttemptAt: now, updatedAt: now })
    .where(and(dueCondition, inArray(messages.id, rowIds), actorGuard))
    .returning({ id: messages.id });
  const remainingQuery = db
    .select({ count: count() })
    .from(messages)
    .where(and(dueCondition, notInArray(messages.id, rowIds)));

  let updated: Array<{ id: string }>;
  let remaining: { count: number } | undefined;
  if (actorUserId !== undefined) {
    const [[writeMembership], updatedRows, [remainingRow]] = await db.batch([
      membershipQuery({ actorUserId, orgId: input.orgId }),
      updateStatement,
      remainingQuery,
    ]);
    assertCanSend(writeMembership);
    updated = updatedRows;
    remaining = remainingRow;
  } else {
    const [updatedRows, [remainingRow]] = await db.batch([
      updateStatement,
      remainingQuery,
    ]);
    updated = updatedRows;
    remaining = remainingRow;
  }
  const updatedIds = new Set(updated.map((row) => row.id));

  const enqueue = input.enqueue ?? enqueuePendingMessage;
  let dispatched = 0;
  for (const row of rows) {
    if (!updatedIds.has(row.id)) continue;
    await enqueue(row.id);
    dispatched += 1;
  }

  return {
    dispatched,
    remaining: Number(remaining?.count ?? 0),
  };
}
