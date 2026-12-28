import { and, asc, eq, exists, inArray, isNull, notExists, sql } from "drizzle-orm";
import { db } from "@/db";
import {
  broadcastRecipients,
  emailSuppressions,
  events,
  messageAttachments,
  messages,
  orgMembers,
} from "@/db/schema";
import { jsonValues } from "@/lib/d1-bulk";
import { authorizeSendingDomain } from "@/lib/domains";
import type { ApiKeyPrincipal } from "@/lib/api-key-auth";
import {
  EmailError,
  normalizeEmailAddress,
  parseEmailAddressField,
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
import {
  recipientSuppressionsQuery,
  requireRecipientsNotSuppressed,
} from "@/lib/messages";

export class MessageLifecycleError extends Error {
  constructor(
    readonly code:
      | "MEMBERSHIP_REQUIRED"
      | "MESSAGE_NOT_FOUND"
      | "NOT_CANCELLABLE"
      | "NOT_RESCHEDULABLE"
      | "NOT_RETRYABLE"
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
  notQueued: "NOT_CANCELLABLE" | "NOT_RESCHEDULABLE" | "NOT_RETRYABLE",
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

/**
 * Queue a message that failed for good to be sent again, as if it were new: its
 * sender must still be allowed, nobody it is for may have opted out since, and
 * it goes through the provider in use now, not the one that failed. An API key
 * reaches its own environment only; leave `environment` out for a signed-in
 * member, who works with both.
 */
export async function retryEmail(input: {
  messageId: string;
  now?: Date;
  principal: Pick<ApiKeyPrincipal, "actorUserId" | "orgId"> &
    Partial<Pick<ApiKeyPrincipal, "environment">>;
}): Promise<MessageDetailRecord> {
  const { messageId, principal } = input;
  const now = input.now ?? new Date();
  if (!Number.isFinite(now.getTime())) {
    throw new RangeError("Retry timestamp must be a valid date.");
  }
  if (!principal.actorUserId) {
    throw new MessageLifecycleError("MEMBERSHIP_REQUIRED");
  }
  const actor = { actorUserId: principal.actorUserId, orgId: principal.orgId };
  const [[membership], [row]] = await db.batch([
    membershipQuery(actor),
    db
      .select({
        bcc: messages.bcc,
        cc: messages.cc,
        environment: messages.environment,
        failedAt: messages.failedAt,
        from: messages.from,
        id: messages.id,
        status: messages.status,
        to: messages.to,
      })
      .from(messages)
      .where(
        and(
          eq(messages.id, messageId),
          eq(messages.orgId, principal.orgId),
          principal.environment
            ? eq(messages.environment, principal.environment)
            : undefined,
        ),
      )
      .limit(1),
  ]);
  assertSendPermission(membership);
  if (!row) throw new MessageLifecycleError("MESSAGE_NOT_FOUND");
  if (row.status !== "failed" || !row.failedAt) {
    throw new MessageLifecycleError("NOT_RETRYABLE");
  }

  const recipients = [...row.to, ...row.cc, ...row.bcc]
    .map(normalizeEmailAddress)
    .filter((address) => address !== null);
  requireRecipientsNotSuppressed(
    row,
    await recipientSuppressionsQuery(principal.orgId, recipients),
  );
  const contactGone = db
    .select({ id: broadcastRecipients.id })
    .from(broadcastRecipients)
    .where(and(eq(broadcastRecipients.messageId, row.id), isNull(broadcastRecipients.contactId)))
    .limit(1);
  if ((await contactGone).length > 0) {
    throw new EmailError("RECIPIENT_SUPPRESSED", [
      { field: "to.0", message: "No longer a contact, so nothing says whether they have opted out." },
    ]);
  }
  const sender = await authorizeSendingDomain({
    environment: row.environment === "live" ? "live" : "test",
    fromDomain: parseEmailAddressField(row.from)?.domain,
    orgId: principal.orgId,
  });

  // Everything checked above is checked again as it is written, so a second
  // retry, a new suppression, or a lost role in between changes nothing.
  const event = messageEventStatements({
    createdAt: now,
    data: {},
    messageId: row.id,
    onlyIf: and(
      eq(messages.status, "queued"),
      eq(messages.attemptCount, 0),
      eq(messages.updatedAt, now),
      sql`not exists (select 1 from ${events} where ${events.messageId} = ${row.id}
        and ${events.type} = 'queued' and ${events.createdAt} = ${now.getTime()})`,
    ),
    type: "queued",
  });
  const results = await db.batch([
    db
      .update(messages)
      .set({
        attemptCount: 0,
        domainId: sender.domainId,
        failedAt: null,
        failureReason: null,
        lastErrorCode: null,
        nextAttemptAt: now,
        outboundProvider: sender.provider,
        status: "queued",
        updatedAt: now,
      })
      .where(
        and(
          eq(messages.id, row.id),
          eq(messages.orgId, principal.orgId),
          eq(messages.status, "failed"),
          eq(messages.failedAt, row.failedAt),
          hasSendPermissionSql(actor),
          notExists(contactGone),
          notExists(
            db
              .select({ one: sql`1` })
              .from(emailSuppressions)
              .where(
                and(
                  eq(emailSuppressions.orgId, principal.orgId),
                  inArray(emailSuppressions.email, jsonValues(recipients)),
                ),
              ),
          ),
        ),
      )
      .returning(messageDetailSelection),
    ...event.statements,
    attachmentsQuery(row.id),
  ]);
  const [updated] = results[0] as Array<Parameters<typeof messageDetailFromRows>[0]>;
  if (!updated) throw new MessageLifecycleError("NOT_RETRYABLE");
  requestMessageJob({ attemptCount: 0, messageId: row.id, runAt: now });
  requestEventWebhookJobs([event.eventId]);

  return messageDetailFromRows(
    updated,
    results[results.length - 1] as Parameters<typeof messageDetailFromRows>[1],
  );
}
