import { and, asc, count, eq, inArray, isNull, lte, notInArray, or } from "drizzle-orm";
import { db } from "@/db";
import { messages } from "@/db/schema";
import { enqueuePendingMessage } from "@/lib/job-queue";

export const QUEUED_SEND_BATCH = 25;

export type QueuedDispatchCounts = {
  dispatched: number;
  remaining: number;
};

export async function dispatchQueuedOrganizationMessages(input: {
  enqueue?: (messageId: string) => Promise<void>;
  limit?: number;
  orgId: string;
}): Promise<QueuedDispatchCounts> {
  const now = new Date();
  const limit =
    Number.isInteger(input.limit) && input.limit !== undefined
      ? Math.max(1, Math.min(input.limit, QUEUED_SEND_BATCH))
      : QUEUED_SEND_BATCH;
  const dueCondition = and(
    eq(messages.orgId, input.orgId),
    eq(messages.status, "queued"),
    or(isNull(messages.scheduledAt), lte(messages.scheduledAt, now)),
  );
  const rows = await db
    .select({ id: messages.id })
    .from(messages)
    .where(dueCondition)
    .orderBy(asc(messages.nextAttemptAt), asc(messages.createdAt), asc(messages.id))
    .limit(limit);

  if (rows.length === 0) {
    return { dispatched: 0, remaining: 0 };
  }

  const updated = await db
    .update(messages)
    .set({ nextAttemptAt: now, updatedAt: now })
    .where(
      and(
        dueCondition,
        inArray(
          messages.id,
          rows.map((row) => row.id),
        ),
      ),
    )
    .returning({ id: messages.id });
  const updatedIds = new Set(updated.map((row) => row.id));

  const enqueue = input.enqueue ?? enqueuePendingMessage;
  const dispatchedIds: string[] = [];
  for (const row of rows) {
    if (!updatedIds.has(row.id)) continue;
    await enqueue(row.id);
    dispatchedIds.push(row.id);
  }

  const remainingCondition =
    dispatchedIds.length > 0
      ? and(dueCondition, notInArray(messages.id, dispatchedIds))
      : dueCondition;
  const [remaining] = await db
    .select({ count: count() })
    .from(messages)
    .where(remainingCondition);

  return {
    dispatched: dispatchedIds.length,
    remaining: Number(remaining?.count ?? 0),
  };
}
