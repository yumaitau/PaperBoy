import { and, asc, eq, exists, inArray, sql } from "drizzle-orm";
import { db } from "@/db";
import { events, messageAttachments, messages, orgMembers } from "@/db/schema";
import type { ApiKeyPrincipal } from "@/lib/api-key-auth";
import {
  EmailError,
  parseRescheduledAt,
  type EmailValidationIssue,
} from "@/lib/email-core";
import {
  isOrgRole,
  requirePermission,
  rolesWithPermission,
} from "@/lib/authorization";
import {
  removeMessageJob,
  requestEventWebhookJobs,
  requestMessageJob,
} from "@/lib/job-queue";
import {
  messageAttachmentSelection,
  messageDetailFromRows,
  messageDetailSelection,
  messageEventStatements,
  type MessageDetailRecord,
} from "@/lib/message-events";

export class MessageLifecycleError extends Error {
  constructor(
    readonly code:
      | "MEMBERSHIP_REQUIRED"
      | "MESSAGE_NOT_FOUND"
      | "NOT_CANCELLABLE"
      | "NOT_RESCHEDULABLE"
      | "VALIDATION_ERROR",
    readonly issues: EmailValidationIssue[] = [],
  ) {
    super(code);
    this.name = "MessageLifecycleError";
  }
}

function assertSendPermission(membership: { role: string } | undefined): void {
  if (!membership || !isOrgRole(membership.role)) {
    throw new MessageLifecycleError("MEMBERSHIP_REQUIRED");
  }
  requirePermission(membership.role, "messages.send");
}

function membershipQuery(principal: { actorUserId: string; orgId: string }) {
  return db
    .select({ role: orgMembers.role })
    .from(orgMembers)
    .where(
      and(
        eq(orgMembers.orgId, principal.orgId),
        eq(orgMembers.userId, principal.actorUserId),
      ),
    )
    .limit(1);
}

async function requireSendPermission(principal: ApiKeyPrincipal): Promise<void> {
  if (!principal.actorUserId) {
    throw new MessageLifecycleError("MEMBERSHIP_REQUIRED");
  }
  const [membership] = await membershipQuery({
    actorUserId: principal.actorUserId,
    orgId: principal.orgId,
  });
  assertSendPermission(membership);
}

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function queuedMessageQuery(principal: ApiKeyPrincipal, messageId: string) {
  return db
    .select({
      attemptCount: messages.attemptCount,
      id: messages.id,
      nextAttemptAt: messages.nextAttemptAt,
      status: messages.status,
    })
    .from(messages)
    .where(
      and(
        eq(messages.id, messageId),
        eq(messages.orgId, principal.orgId),
        eq(messages.environment, principal.environment),
      ),
    )
    .limit(1);
}

/**
 * Re-check caller permission and current message state in one atomic D1 batch
 * after a guarded lifecycle update matched zero rows, then throw the most
 * accurate error (membership/permission -> MESSAGE_NOT_FOUND -> `notQueued`).
 */
async function throwLifecycleMiss(
  principal: ApiKeyPrincipal,
  messageId: string,
  notQueued: "NOT_CANCELLABLE" | "NOT_RESCHEDULABLE",
): Promise<never> {
  if (!principal.actorUserId) {
    throw new MessageLifecycleError("MEMBERSHIP_REQUIRED");
  }
  const [[membership], [row]] = await db.batch([
    membershipQuery({
      actorUserId: principal.actorUserId,
      orgId: principal.orgId,
    }),
    queuedMessageQuery(principal, messageId),
  ]);
  assertSendPermission(membership);
  if (!row) throw new MessageLifecycleError("MESSAGE_NOT_FOUND");
  throw new MessageLifecycleError(notQueued);
}

const SEND_ROLES = rolesWithPermission("messages.send");

function hasSendPermissionSql(principal: { actorUserId: string; orgId: string }) {
  return exists(
    db
      .select({ one: sql`1` })
      .from(orgMembers)
      .where(
        and(
          eq(orgMembers.orgId, principal.orgId),
          eq(orgMembers.userId, principal.actorUserId),
          inArray(orgMembers.role, SEND_ROLES),
        ),
      ),
  );
}

function attachmentsQuery(messageId: string) {
  return db
    .select(messageAttachmentSelection)
    .from(messageAttachments)
    .where(eq(messageAttachments.messageId, messageId))
    .orderBy(asc(messageAttachments.position));
}

export async function rescheduleEmail(input: {
  messageId: string;
  now?: Date;
  payload: unknown;
  principal: ApiKeyPrincipal;
}): Promise<MessageDetailRecord> {
  const now = input.now ?? new Date();
  if (!Number.isFinite(now.getTime())) {
    throw new RangeError("Reschedule timestamp must be a valid date.");
  }
  if (!input.principal.actorUserId) {
    throw new MessageLifecycleError("MEMBERSHIP_REQUIRED");
  }
  const isUuid = UUID_PATTERN.test(input.messageId);
  let row:
    | {
        attemptCount: number;
        id: string;
        nextAttemptAt: Date;
        status: string;
      }
    | undefined;
  if (isUuid) {
    const [[membership], [found]] = await db.batch([
      membershipQuery({
        actorUserId: input.principal.actorUserId,
        orgId: input.principal.orgId,
      }),
      queuedMessageQuery(input.principal, input.messageId),
    ]);
    assertSendPermission(membership);
    row = found;
  } else {
    await requireSendPermission(input.principal);
  }

  let scheduledAt: Date | null;
  try {
    scheduledAt = parseRescheduledAt(input.payload, now);
  } catch (error) {
    if (error instanceof EmailError) {
      throw new MessageLifecycleError("VALIDATION_ERROR", error.issues);
    }
    throw error;
  }

  if (!row) throw new MessageLifecycleError("MESSAGE_NOT_FOUND");
  if (row.status !== "queued") {
    throw new MessageLifecycleError("NOT_RESCHEDULABLE");
  }
  // Guard on the state we read and current membership: if the worker claimed
  // the message, membership was revoked, or another request rescheduled or
  // cancelled it meanwhile, the update misses cleanly.
  const [[updated], attachments] = await db.batch([
    db
      .update(messages)
      .set({
        nextAttemptAt: scheduledAt ?? now,
        scheduledAt,
        updatedAt: now,
      })
      .where(
        and(
          eq(messages.id, row.id),
          eq(messages.orgId, input.principal.orgId),
          eq(messages.environment, input.principal.environment),
          eq(messages.status, "queued"),
          eq(messages.attemptCount, row.attemptCount),
          eq(messages.nextAttemptAt, row.nextAttemptAt),
          hasSendPermissionSql({
            actorUserId: input.principal.actorUserId,
            orgId: input.principal.orgId,
          }),
        ),
      )
      .returning(messageDetailSelection),
    attachmentsQuery(row.id),
  ]);
  if (!updated) {
    await throwLifecycleMiss(input.principal, input.messageId, "NOT_RESCHEDULABLE");
  }
  const locked = { attemptCount: row.attemptCount, nextAttemptAt: row.nextAttemptAt };

  await removeMessageJob({
    attemptCount: locked.attemptCount,
    messageId: input.messageId,
    runAt: locked.nextAttemptAt,
  });
  requestMessageJob({
    attemptCount: locked.attemptCount,
    messageId: input.messageId,
    runAt: scheduledAt ?? now,
  });

  return messageDetailFromRows(updated, attachments);
}

export async function cancelEmail(input: {
  messageId: string;
  now?: Date;
  principal: ApiKeyPrincipal;
}): Promise<MessageDetailRecord> {
  const now = input.now ?? new Date();
  if (!Number.isFinite(now.getTime())) {
    throw new RangeError("Cancel timestamp must be a valid date.");
  }
  if (!input.principal.actorUserId) {
    throw new MessageLifecycleError("MEMBERSHIP_REQUIRED");
  }
  if (!UUID_PATTERN.test(input.messageId)) {
    await requireSendPermission(input.principal);
    throw new MessageLifecycleError("MESSAGE_NOT_FOUND");
  }
  const [[membership], [row]] = await db.batch([
    membershipQuery({
      actorUserId: input.principal.actorUserId,
      orgId: input.principal.orgId,
    }),
    queuedMessageQuery(input.principal, input.messageId),
  ]);
  assertSendPermission(membership);
  if (!row) throw new MessageLifecycleError("MESSAGE_NOT_FOUND");
  if (row.status !== "queued") {
    throw new MessageLifecycleError("NOT_CANCELLABLE");
  }
  const queued = and(
    eq(messages.id, row.id),
    eq(messages.orgId, input.principal.orgId),
    eq(messages.environment, input.principal.environment),
    eq(messages.status, "queued"),
    eq(messages.attemptCount, row.attemptCount),
    hasSendPermissionSql({
      actorUserId: input.principal.actorUserId,
      orgId: input.principal.orgId,
    }),
  );
  // Cancel and record the event atomically; guard on the exact post-update
  // state AND absence of any prior cancelled event so concurrent same-ms calls
  // cannot emit a duplicate cancelled event or duplicate webhooks.
  const event = messageEventStatements({
    createdAt: now,
    data: {},
    messageId: row.id,
    onlyIf: and(
      eq(messages.status, "cancelled"),
      eq(messages.cancelledAt, now),
      sql`not exists (select 1 from ${events} where ${events.messageId} = ${row.id} and ${events.type} = 'cancelled')`,
    ),
    type: "cancelled",
  });
  const batchResults = await db.batch([
    db
      .update(messages)
      .set({
        cancelledAt: now,
        leaseExpiresAt: null,
        status: "cancelled",
        updatedAt: now,
        workerId: null,
      })
      .where(queued)
      .returning(messageDetailSelection),
    ...event.statements,
    attachmentsQuery(row.id),
  ]);
  const cancelled = batchResults[0] as Array<
    Parameters<typeof messageDetailFromRows>[0]
  >;
  const attachments = batchResults[batchResults.length - 1] as Parameters<
    typeof messageDetailFromRows
  >[1];
  if (cancelled.length !== 1) {
    await throwLifecycleMiss(input.principal, input.messageId, "NOT_CANCELLABLE");
  }
  const locked = { attemptCount: row.attemptCount, nextAttemptAt: row.nextAttemptAt };

  await removeMessageJob({
    attemptCount: locked.attemptCount,
    messageId: input.messageId,
    runAt: locked.nextAttemptAt,
  });
  requestEventWebhookJobs([event.eventId]);

  return messageDetailFromRows(cancelled[0], attachments);
}
