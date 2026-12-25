import { and, eq } from "drizzle-orm";
import { db } from "@/db";
import { messages, orgMembers } from "@/db/schema";
import type { ApiKeyPrincipal } from "@/lib/api-key-auth";
import {
  EmailError,
  parseRescheduledAt,
  type EmailValidationIssue,
} from "@/lib/email-core";
import { isOrgRole, requirePermission } from "@/lib/authorization";
import {
  removeMessageJob,
  requestEventWebhookJobs,
  requestMessageJob,
} from "@/lib/job-queue";
import {
  getMessageDetail,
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
 * Load the caller's message and require it to still be queued. Throws
 * MESSAGE_NOT_FOUND outside the principal's org/environment, else `notQueued`.
 */
async function readQueuedMessage(
  principal: ApiKeyPrincipal,
  messageId: string,
  notQueued: "NOT_CANCELLABLE" | "NOT_RESCHEDULABLE",
) {
  if (!UUID_PATTERN.test(messageId)) {
    throw new MessageLifecycleError("MESSAGE_NOT_FOUND");
  }
  const [row] = await queuedMessageQuery(principal, messageId);
  if (!row) throw new MessageLifecycleError("MESSAGE_NOT_FOUND");
  if (row.status !== "queued") throw new MessageLifecycleError(notQueued);
  return row;
}

function lifecycleContext(principal: ApiKeyPrincipal, messageId: string) {
  return {
    actorUserId: principal.actorUserId,
    environment: principal.environment,
    messageId,
    orgId: principal.orgId,
  };
}

export async function rescheduleEmail(input: {
  messageId: string;
  now?: Date;
  payload: unknown;
  principal: ApiKeyPrincipal;
}): Promise<MessageDetailRecord> {
  const now = input.now ?? new Date();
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
  // Guard on the state we read: if the worker claimed the message or another
  // request rescheduled or cancelled it meanwhile, the update misses.
  const [updated] = await db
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
      ),
    )
    .returning({ id: messages.id });
  if (!updated) {
    await readQueuedMessage(input.principal, input.messageId, "NOT_RESCHEDULABLE");
    throw new MessageLifecycleError("NOT_RESCHEDULABLE");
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

  return getMessageDetail(lifecycleContext(input.principal, input.messageId));
}

export async function cancelEmail(input: {
  messageId: string;
  now?: Date;
  principal: ApiKeyPrincipal;
}): Promise<MessageDetailRecord> {
  const now = input.now ?? new Date();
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
  );
  // Cancel and record the event atomically; the event is guarded on the exact
  // post-update state so it is skipped if the guarded update missed.
  const event = messageEventStatements({
    createdAt: now,
    data: {},
    messageId: row.id,
    onlyIf: and(eq(messages.status, "cancelled"), eq(messages.cancelledAt, now)),
    type: "cancelled",
  });
  const [cancelled] = await db.batch([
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
      .returning({ id: messages.id }),
    ...event.statements,
  ]);
  if (cancelled.length !== 1) {
    await readQueuedMessage(input.principal, input.messageId, "NOT_CANCELLABLE");
    throw new MessageLifecycleError("NOT_CANCELLABLE");
  }
  const locked = { attemptCount: row.attemptCount, nextAttemptAt: row.nextAttemptAt };

  await removeMessageJob({
    attemptCount: locked.attemptCount,
    messageId: input.messageId,
    runAt: locked.nextAttemptAt,
  });
  requestEventWebhookJobs([event.eventId]);

  return getMessageDetail(lifecycleContext(input.principal, input.messageId));
}
