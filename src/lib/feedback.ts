import { and, eq, inArray, sql } from "drizzle-orm";
import { db } from "@/db";
import {
  emailSuppressions,
  feedbackIngestions,
  messages,
  orgMembers,
} from "@/db/schema";
import { isOrgRole, requirePermission } from "@/lib/authorization";
import { jsonValues } from "@/lib/d1-bulk";
import { normalizeEmailAddress } from "@/lib/email-core";
import {
  FeedbackError,
  parseFeedbackReport,
  type FeedbackClassification,
} from "@/lib/feedback-core";
import { requestEventWebhookJobs } from "@/lib/job-queue";
import { messageEventStatements } from "@/lib/message-events";
import { isPostgresErrorCode } from "@/lib/postgres-errors";

type BatchStatement = Parameters<typeof db.batch>[0][number];

export type FeedbackIngestionResult = {
  classification: FeedbackClassification;
  createdAt: Date;
  eventId: string;
  messageId: string;
  replayed: boolean;
  suppressed: boolean;
};

function addsSuppression(classification: FeedbackClassification): boolean {
  return classification === "hard_bounce" || classification === "complaint";
}

export async function ingestFeedbackReport(input: {
  actorUserId: string | null;
  now?: Date;
  orgId: string;
  raw: Buffer;
}): Promise<FeedbackIngestionResult[]> {
  if (!input.actorUserId) {
    throw new FeedbackError("MEMBERSHIP_REQUIRED");
  }

  const actorUserId = input.actorUserId;
  const [currentMembership] = await db
    .select({ role: orgMembers.role })
    .from(orgMembers)
    .where(
      and(
        eq(orgMembers.orgId, input.orgId),
        eq(orgMembers.userId, actorUserId),
      ),
    )
    .limit(1);

  if (!currentMembership || !isOrgRole(currentMembership.role)) {
    throw new FeedbackError("MEMBERSHIP_REQUIRED");
  }

  requirePermission(currentMembership.role, "feedback.ingest");
  const parsed = await parseFeedbackReport(input.raw);
  const now = input.now ?? new Date();

  // D1 has no interactive transactions or row locks. Reads happen first; then
  // every new outcome's event (+ webhook fan-out), suppression and ingestion
  // row commit in one batch. A concurrent ingestion of the same report trips
  // the feedback_ingestions unique index, which rolls back the whole batch; the
  // retry then reads those rows back as replays.
  try {
    return await ingestParsedReport(input.orgId, parsed, now);
  } catch (error) {
    if (!isPostgresErrorCode(error, "23505")) throw error;
    return ingestParsedReport(input.orgId, parsed, now);
  }
}

async function ingestParsedReport(
  orgId: string,
  parsed: Awaited<ReturnType<typeof parseFeedbackReport>>,
  now: Date,
): Promise<FeedbackIngestionResult[]> {
  const results: FeedbackIngestionResult[] = [];
  const statements: BatchStatement[] = [];
  const newEventIds: string[] = [];
  const seen = new Set<string>();
  const uniqueMessageIds = [
    ...new Set(parsed.outcomes.map((outcome) => outcome.messageId)),
  ];

  const [messageRows, existingRows] =
    uniqueMessageIds.length > 0
      ? await Promise.all([
          db
            .select({
              bcc: messages.bcc,
              cc: messages.cc,
              id: messages.id,
              to: messages.to,
            })
            .from(messages)
            .where(
              and(
                eq(messages.orgId, orgId),
                inArray(messages.id, jsonValues(uniqueMessageIds)),
              ),
            ),
          db
            .select({
              classification: feedbackIngestions.classification,
              createdAt: feedbackIngestions.createdAt,
              eventId: feedbackIngestions.eventId,
              messageId: feedbackIngestions.messageId,
              recipient: feedbackIngestions.recipient,
            })
            .from(feedbackIngestions)
            .where(
              and(
                eq(feedbackIngestions.orgId, orgId),
                eq(feedbackIngestions.reportSha256, parsed.reportSha256),
                inArray(
                  feedbackIngestions.messageId,
                  jsonValues(uniqueMessageIds),
                ),
              ),
            ),
        ])
      : [[], []];

  const recipientSetsByMessageId = new Map<string, Set<string>>();
  for (const row of messageRows) {
    const normalized = new Set<string>();
    for (const recipient of [...row.to, ...row.cc, ...row.bcc]) {
      const address = normalizeEmailAddress(recipient);
      if (address) normalized.add(address);
    }
    recipientSetsByMessageId.set(row.id, normalized);
  }

  const existingByKey = new Map(
    existingRows.map((row) => [
      `${row.messageId}\0${row.recipient}\0${row.classification}`,
      row,
    ]),
  );

  for (const outcome of parsed.outcomes) {
    const dedupKey = `${outcome.messageId}\0${outcome.recipient}\0${outcome.classification}`;
    if (seen.has(dedupKey)) {
      continue;
    }
    seen.add(dedupKey);
    const recipients = recipientSetsByMessageId.get(outcome.messageId);

    if (!recipients || !recipients.has(outcome.recipient)) {
      continue;
    }

    const existing = existingByKey.get(dedupKey);

    if (existing) {
      results.push({
        classification: existing.classification,
        createdAt: existing.createdAt,
        eventId: existing.eventId,
        messageId: existing.messageId,
        replayed: true,
        suppressed: addsSuppression(existing.classification),
      });
      continue;
    }

    const event = messageEventStatements({
      createdAt: now,
      data: {
        classification: outcome.classification,
        ...(outcome.status ? { status: outcome.status } : {}),
      },
      messageId: outcome.messageId,
      type: outcome.classification === "complaint" ? "complained" : "bounced",
    });
    statements.push(...event.statements);
    newEventIds.push(event.eventId);

    if (addsSuppression(outcome.classification)) {
      const reason =
        outcome.classification === "complaint" ? "complained" : "bounced";
      statements.push(
        db
          .insert(emailSuppressions)
          .values({
            createdAt: now,
            email: outcome.recipient,
            orgId,
            reason,
            updatedAt: now,
          })
          .onConflictDoUpdate({
            set: {
              reason: sql`case when ${emailSuppressions.reason} = 'complained' then 'complained' else ${reason} end`,
              updatedAt: sql`case when ${emailSuppressions.reason} = 'complained' and ${reason} != 'complained' then ${emailSuppressions.updatedAt} else ${now.getTime()} end`,
            },
            target: [emailSuppressions.orgId, emailSuppressions.email],
          }),
      );
    }

    statements.push(
      db.insert(feedbackIngestions).values({
        classification: outcome.classification,
        createdAt: now,
        eventId: event.eventId,
        messageId: outcome.messageId,
        orgId,
        recipient: outcome.recipient,
        reportSha256: parsed.reportSha256,
        status: outcome.status,
      }),
    );
    results.push({
      classification: outcome.classification,
      createdAt: now,
      eventId: event.eventId,
      messageId: outcome.messageId,
      replayed: false,
      suppressed: addsSuppression(outcome.classification),
    });
  }

  if (results.length === 0) {
    throw new FeedbackError("NO_MATCHING_MESSAGE");
  }

  if (statements.length > 0) {
    await db.batch(statements as [BatchStatement, ...BatchStatement[]]);
    requestEventWebhookJobs(newEventIds);
  }

  return results;
}
