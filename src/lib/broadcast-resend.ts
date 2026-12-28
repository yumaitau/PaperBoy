import { and, eq, exists, inArray, isNotNull, lte, ne, sql } from "drizzle-orm";
import { db } from "@/db";
import { broadcastRecipients, broadcasts, messages, orgMembers } from "@/db/schema";
import { rolesWithPermission } from "@/lib/authorization";
import { BroadcastError } from "@/lib/broadcast-core";
import { requireOrganizationPermission } from "@/lib/broadcasts";
import { authorizeSendingDomain } from "@/lib/domains";
import { parseEmailAddressField } from "@/lib/email-core";
import { DEFAULT_RECONCILE_LIMIT } from "@/lib/job-queue";
import { manyMessageEventStatements } from "@/lib/message-events";
import { PROVIDER_CODES } from "@/lib/provider-trouble";

/** Sending one again rewrites the whole email, and D1 gives one statement 30 seconds. */
const SENT_AGAIN_AT_ONCE = 500;

/**
 * `again` counts those that failed through no fault of their own and whose contact is
 * still there. Once that is deleted, nothing says any more whether they had opted out.
 */
export type FailedBroadcastEmails = { again: number; failed: number };

/**
 * Emails of each broadcast that failed after it had passed them on, which its own
 * figures leave out. Somebody who opted out in between is no failure.
 */
export async function failedBroadcastEmails(input: {
  orgId: string;
}): Promise<Map<string, FailedBroadcastEmails>> {
  const rows = await db
    .select({
      again: sql<number>`sum(${and(inArray(messages.lastErrorCode, PROVIDER_CODES), isNotNull(broadcastRecipients.contactId))})`,
      broadcastId: broadcastRecipients.broadcastId,
      failed: sql<number>`count(*)`,
    })
    .from(messages)
    .innerJoin(broadcastRecipients, eq(broadcastRecipients.messageId, messages.id))
    .where(
      and(
        eq(messages.orgId, input.orgId),
        eq(messages.status, "failed"),
        ne(messages.lastErrorCode, "recipient_suppressed"),
      ),
    )
    .groupBy(broadcastRecipients.broadcastId);
  return new Map(rows.map(({ again, broadcastId, failed }) => [broadcastId, { again, failed }]));
}

/**
 * Queue the emails of a completed broadcast again that failed because the provider
 * could not be reached, or refused the account or the sender's domain. Whoever has
 * opted out since is left out by the worker, which asks before every email, and
 * whoever is no longer a contact is left out here.
 * Returns how many are back in the queue; the cron passes them on minute by minute.
 */
export async function resendFailedBroadcastEmails(input: {
  actorUserId: string;
  atOnce?: number;
  broadcastId: string;
  orgId: string;
  perMinute?: number;
}): Promise<number> {
  await requireOrganizationPermission({ ...input, permission: "broadcasts.create" });
  const [broadcast] = await db
    .select({ environment: broadcasts.environment, from: broadcasts.from, status: broadcasts.status })
    .from(broadcasts)
    .where(and(eq(broadcasts.id, input.broadcastId), eq(broadcasts.orgId, input.orgId)))
    .limit(1);
  if (!broadcast) throw new BroadcastError("BROADCAST_NOT_FOUND");
  if (broadcast.status !== "completed") throw new BroadcastError("INVALID_TRANSITION");
  // The provider in use now, which need not be the one that failed.
  const sender = await authorizeSendingDomain({
    environment: broadcast.environment === "live" ? "live" : "test",
    fromDomain: parseEmailAddressField(broadcast.from)?.domain,
    orgId: input.orgId,
  });

  const started = new Date();
  const toSendAgain = and(
    eq(messages.orgId, input.orgId),
    eq(messages.status, "failed"),
    inArray(messages.lastErrorCode, PROVIDER_CODES),
    // One that fails again meanwhile waits for the next click.
    lte(messages.failedAt, started),
    exists(
      db
        .select({ one: sql`1` })
        .from(broadcastRecipients)
        .innerJoin(broadcasts, eq(broadcasts.id, broadcastRecipients.broadcastId))
        .where(
          and(
            eq(broadcastRecipients.messageId, messages.id),
            isNotNull(broadcastRecipients.contactId),
            eq(broadcasts.id, input.broadcastId),
            eq(broadcasts.status, "completed"),
          ),
        ),
    ),
    exists(
      db
        .select({ one: sql`1` })
        .from(orgMembers)
        .where(
          and(
            eq(orgMembers.orgId, input.orgId),
            eq(orgMembers.userId, input.actorUserId),
            inArray(orgMembers.role, rolesWithPermission("broadcasts.create")),
          ),
        ),
    ),
  );
  const failed = db
    .select({ id: messages.id })
    .from(messages)
    .where(toSendAgain)
    .limit(input.atOnce ?? SENT_AGAIN_AT_ONCE);

  let total = 0;
  for (let ids = (await failed).map(({ id }) => id); ids.length > 0; ) {
    const now = new Date();
    const [queued, , , next] = await db.batch([
      db
        .update(messages)
        .set({
          attemptCount: 0,
          domainId: sender.domainId,
          failedAt: null,
          failureReason: null,
          lastErrorCode: null,
          // No faster than the cron passes them on, or the last would look overdue.
          nextAttemptAt: new Date(now.getTime() + Math.floor(total / (input.perMinute ?? DEFAULT_RECONCILE_LIMIT)) * 60_000),
          outboundProvider: sender.provider,
          status: "queued",
          updatedAt: now,
        })
        .where(
          and(toSendAgain, sql`${messages.id} in (select value from json_each(${JSON.stringify(ids)}))`),
        )
        .returning({ id: messages.id }),
      ...manyMessageEventStatements({
        createdAt: now,
        messageIds: ids,
        onlyIf: and(
          eq(messages.status, "queued"),
          eq(messages.attemptCount, 0),
          eq(messages.updatedAt, now),
        )!,
        type: "queued",
      }),
      failed,
    ]);
    total += queued.length;
    ids = next.map(({ id }) => id);
  }
  return total;
}
