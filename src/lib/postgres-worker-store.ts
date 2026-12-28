import { and, asc, eq, inArray, lte, or, sql } from "drizzle-orm";
import { db } from "@/db";
import {
  broadcastRecipients,
  broadcasts,
  contacts,
  emailSuppressions,
  events,
  messages,
} from "@/db/schema";
import { jsonValues } from "@/lib/d1-bulk";
import { normalizeEmailAddress, type MessageDeliveryMode } from "@/lib/email-core";
import { requestEventWebhookJobs } from "@/lib/job-queue";
import { messageEventStatements } from "@/lib/message-events";
import { BROADCAST_DELETED } from "@/lib/message-status-core";
import { isOutboundProvider } from "@/lib/outbound-provider-core";
import { loadMessageAttachments } from "@/lib/stored-message-attachments";
import { suppressionMessage, type SuppressionReason } from "@/lib/suppression-core";
import {
  OutboundDeliveryError,
  type DeliveryRefusal,
  type WorkerStore,
} from "@/lib/worker-core";

function validWorkerId(workerId: string): boolean {
  return (
    workerId.length >= 1 &&
    workerId.length <= 128 &&
    !/[\u0000-\u001f\u007f]/.test(workerId)
  );
}

function deliveryMode(value: string): MessageDeliveryMode {
  return value === "live" ? "live" : "test-sink";
}

function outboundProvider(value: string) {
  return isOutboundProvider(value) ? value : "test-sink";
}

/**
 * Why this email must not go out after all, or null. It was checked when it was
 * queued, but it may have waited since: for its schedule, or for a limit of the
 * provider. Its broadcast may have been cancelled, or its recipient have left. Marking a contact as unsubscribed only stops broadcasts:
 * those to its audience, or all of them if it is the organisation's own contact.
 */
async function deliveryRefusal(message: {
  bcc: string[];
  cc: string[];
  id: string;
  lastErrorCode: string | null;
  orgId: string;
  to: string[];
}): Promise<DeliveryRefusal | null> {
  if (message.lastErrorCode === BROADCAST_DELETED) return "broadcast-cancelled";
  const recipients = jsonValues(
    [...message.to, ...message.cc, ...message.bcc].flatMap(
      (recipient) => normalizeEmailAddress(recipient) ?? [],
    ),
  );
  // The mark is read again, as a contact can be deleted between the claim and this.
  const [refused] = await db.all<{ reason: SuppressionReason | "cancelled" }>(sql`
    select 'cancelled' as reason from ${messages}
    where id = ${message.id} and (last_error_code = ${BROADCAST_DELETED} or exists (
      select 1 from ${broadcastRecipients} as recipient
      join ${broadcasts} as broadcast on broadcast.id = recipient.broadcast_id
      where recipient.message_id = ${message.id} and broadcast.status = 'cancelled'))
    union all
    select reason from ${emailSuppressions}
    where org_id = ${message.orgId} and email in ${recipients}
    union all
    select 'unsubscribed' from ${broadcastRecipients} as recipient
    join ${contacts} as contact on contact.id = recipient.contact_id
    where recipient.message_id = ${message.id} and contact.unsubscribed_at is not null
    union all
    select 'unsubscribed' from ${broadcastRecipients} as recipient
    join ${contacts} as contact
      on contact.org_id = ${message.orgId} and contact.email = recipient.email
    join ${broadcasts} as broadcast on broadcast.id = recipient.broadcast_id
    where recipient.message_id = ${message.id} and contact.unsubscribed_at is not null
      and (contact.audience_id is null or contact.audience_id = broadcast.source_audience_id)
    limit 1
  `);
  if (!refused) return null;
  return refused.reason === "cancelled"
    ? "broadcast-cancelled"
    : { suppressed: suppressionMessage(refused.reason) };
}

async function markOwnedMessage(
  input: { attemptCount: number; messageId: string; workerId: string },
  values: Partial<typeof messages.$inferInsert>,
): Promise<boolean> {
  const updated = await db
    .update(messages)
    .set(values)
    .where(
      and(
        eq(messages.id, input.messageId),
        eq(messages.attemptCount, input.attemptCount),
        eq(messages.status, "sending"),
        eq(messages.workerId, input.workerId),
      ),
    )
    .returning({ id: messages.id });
  return updated.length === 1;
}

export const postgresWorkerStore: WorkerStore = {
  /**
   * Lease the earliest due queued message or expired send in the requested modes,
   * optionally restricted to one ID. A single conditional UPDATE prevents competing claims; it increments the attempt and returns persisted delivery fields.
   * Return null when none is eligible; reject invalid worker IDs. Trusted workers
   * must load attachment bytes separately and use the lease fields on completion.
   */
  async claim(input) {
    if (!validWorkerId(input.workerId)) {
      throw new Error("Worker ID must be 1-128 characters without controls.");
    }

    if (input.deliveryModes.length === 0) {
      return null;
    }

    // D1 has no SELECT ... FOR UPDATE SKIP LOCKED. Claim with one conditional
    // UPDATE whose WHERE re-checks eligibility: D1 executes statements one at a
    // time, so exactly one concurrent claimer can win a given row.
    const eligible = and(
      ...(input.messageId ? [eq(messages.id, input.messageId)] : []),
      inArray(messages.deliveryMode, input.deliveryModes),
      or(
        and(eq(messages.status, "queued"), lte(messages.nextAttemptAt, input.now)),
        and(eq(messages.status, "sending"), lte(messages.leaseExpiresAt, input.now)),
      ),
    );
    const candidate = db
      .select({ id: messages.id })
      .from(messages)
      .where(eligible)
      .orderBy(asc(messages.nextAttemptAt), asc(messages.createdAt), asc(messages.id))
      .limit(1);

    const [claimed] = await db
      .update(messages)
      .set({
        attemptCount: sql`${messages.attemptCount} + 1`,
        lastAttemptAt: input.now,
        leaseExpiresAt: input.leaseExpiresAt,
        status: "sending",
        updatedAt: input.now,
        workerId: input.workerId,
      })
      .where(and(inArray(messages.id, candidate), eligible))
      .returning({
        attemptCount: messages.attemptCount,
        bcc: messages.bcc,
        cc: messages.cc,
        deliveryMode: messages.deliveryMode,
        environment: messages.environment,
        from: messages.from,
        headers: messages.headers,
        html: messages.html,
        id: messages.id,
        lastErrorCode: messages.lastErrorCode,
        replyTo: messages.replyTo,
        orgId: messages.orgId,
        provider: messages.outboundProvider,
        subject: messages.subject,
        text: messages.textBody,
        to: messages.to,
      });

    if (!claimed) {
      return null;
    }

    return {
      ...claimed,
      refusal: await deliveryRefusal(claimed),
      deliveryMode: deliveryMode(claimed.deliveryMode),
      environment: claimed.environment === "live" ? "live" : "test",
      provider: outboundProvider(claimed.provider),
    };
  },

  /**
   * Load and integrity-check the claimed message's stored bytes, then project the
   * filename, MIME type, and CID needed by adapters. A failure is tried again, and
   * is said to be about the attachments, not about the provider. This internal
   * worker method does not authorize access to the message ID.
   */
  async loadAttachments(messageId) {
    const attachments = await loadMessageAttachments({ messageId }).catch(() => {
      throw new OutboundDeliveryError({
        code: "attachments_unavailable",
        reason: "The email's attachments could not be read from storage.",
        retryable: true,
      });
    });
    return attachments.map((attachment) => ({
      content: attachment.content,
      contentId: attachment.contentId,
      contentType: attachment.contentType,
      filename: attachment.filename,
    }));
  },

  async markCancelled(input) {
    const event = messageEventStatements({
      createdAt: input.now,
      data: {},
      messageId: input.messageId,
      onlyIf: and(
        eq(messages.status, "cancelled"),
        eq(messages.cancelledAt, input.now),
        eq(messages.attemptCount, input.attemptCount),
        sql`not exists (select 1 from ${events} where ${events.messageId} = ${input.messageId} and ${events.type} = 'cancelled')`,
      ),
      type: "cancelled",
    });
    const [updated] = await db.batch([
      db
        .update(messages)
        .set({
          cancelledAt: input.now,
          leaseExpiresAt: null,
          status: "cancelled",
          updatedAt: input.now,
          workerId: null,
        })
        .where(
          and(
            eq(messages.id, input.messageId),
            eq(messages.attemptCount, input.attemptCount),
            eq(messages.status, "sending"),
            eq(messages.workerId, input.workerId),
          ),
        )
        .returning({ id: messages.id }),
      ...event.statements,
    ]);
    if (updated.length !== 1) return false;
    requestEventWebhookJobs([event.eventId]);
    return true;
  },

  markFailed(input) {
    return markOwnedMessage(input, {
      failedAt: input.now,
      failureReason: input.reason,
      lastErrorCode: input.code,
      leaseExpiresAt: null,
      status: "failed",
      updatedAt: input.now,
      workerId: null,
    });
  },

  async markRetry(input) {
    const updated = await db
      .update(messages)
      .set({
        ...(input.consumeAttempt
          ? {}
          : { attemptCount: sql`max(0, ${messages.attemptCount} - 1)` }),
        failureReason: input.reason,
        lastErrorCode: sql`iif(${messages.lastErrorCode} = ${BROADCAST_DELETED}, ${BROADCAST_DELETED}, ${input.code})`,
        leaseExpiresAt: null,
        nextAttemptAt: input.nextAttemptAt,
        status: "queued",
        updatedAt: input.now,
        workerId: null,
      })
      .where(
        and(
          eq(messages.id, input.messageId),
          eq(messages.attemptCount, input.attemptCount),
          eq(messages.status, "sending"),
          eq(messages.workerId, input.workerId),
        ),
      )
      .returning({ id: messages.id });
    return updated.length === 1;
  },

  async markSent(input) {
    const owned = and(
      eq(messages.id, input.messageId),
      eq(messages.attemptCount, input.attemptCount),
      eq(messages.status, "sending"),
      eq(messages.workerId, input.workerId),
    );
    // Mark sent and record the delivered event atomically. The event statements
    // are guarded on the post-update state and this lease's attemptCount so a
    // stale worker colliding on the same millisecond cannot emit a duplicate
    // delivered event or duplicate webhooks.
    const event = messageEventStatements({
      createdAt: input.now,
      data: {},
      messageId: input.messageId,
      onlyIf: and(
        eq(messages.status, "sent"),
        eq(messages.sentAt, input.now),
        eq(messages.attemptCount, input.attemptCount),
        sql`not exists (select 1 from ${events} where ${events.messageId} = ${input.messageId} and ${events.type} = 'delivered' and ${events.createdAt} = ${input.now.getTime()})`,
      ),
      type: "delivered",
    });
    const [updated] = await db.batch([
      db
        .update(messages)
        .set({
          failedAt: null,
          failureReason: null,
          lastErrorCode: null,
          leaseExpiresAt: null,
          providerMessageId: input.providerMessageId,
          sentAt: input.now,
          status: "sent",
          updatedAt: input.now,
          workerId: null,
        })
        .where(owned)
        .returning({ id: messages.id }),
      ...(input.withoutEvent ? [] : event.statements),
    ]);
    if (updated.length === 1) {
      if (!input.withoutEvent) requestEventWebhookJobs([event.eventId]);
      return true;
    }
    return false;
  },
};
