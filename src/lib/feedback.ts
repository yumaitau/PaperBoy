import { and, eq, inArray, sql } from "drizzle-orm";
import { db } from "@/db";
import {
  emailSuppressions,
  feedbackIngestions,
  messages,
  orgMembers,
} from "@/db/schema";
import {
  isOrgRole,
  requirePermission,
  rolesWithPermission,
} from "@/lib/authorization";
import { jsonChunks, jsonValuesChunk } from "@/lib/d1-bulk";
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

const FEEDBACK_INGEST_ROLES = rolesWithPermission("feedback.ingest");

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

function assertFeedbackActor(membership: { role: string } | undefined): void {
  if (!membership || !isOrgRole(membership.role)) {
    throw new FeedbackError("MEMBERSHIP_REQUIRED");
  }
  requirePermission(membership.role, "feedback.ingest");
}

function hasFeedbackIngestPermissionSql(input: {
  actorUserId: string;
  orgId: string;
}) {
  return sql`exists (
    select 1 from ${orgMembers}
    where ${orgMembers.orgId} = ${input.orgId}
      and ${orgMembers.userId} = ${input.actorUserId}
      and ${inArray(orgMembers.role, FEEDBACK_INGEST_ROLES)}
  )`;
}

export async function ingestFeedbackReport(input: {
  actorUserId: string | null;
  /** A test key only reports on test email. Others report on any. */
  environment?: "live" | "test";
  now?: Date;
  orgId: string;
  raw: Buffer;
}): Promise<FeedbackIngestionResult[]> {
  if (!input.actorUserId) {
    throw new FeedbackError("MEMBERSHIP_REQUIRED");
  }

  const actorUserId = input.actorUserId;
  const [currentMembership] = await membershipQuery({
    actorUserId,
    orgId: input.orgId,
  });
  assertFeedbackActor(currentMembership);

  const parsed = await parseFeedbackReport(input.raw);
  const now = input.now ?? new Date();
  if (!Number.isFinite(now.getTime())) {
    throw new RangeError("Feedback timestamp must be a valid date.");
  }

  // D1 has no interactive transactions or row locks. Reads happen first; then
  // every new outcome's event (+ webhook fan-out), suppression and ingestion
  // row commit in one guarded batch. A concurrent ingestion of the same report
  // trips the feedback_ingestions unique index, rolling back the whole batch;
  // the retry then reads those rows back as replays.
  try {
    return await ingestParsedReport(input.orgId, actorUserId, parsed, now, input.environment);
  } catch (error) {
    if (!isPostgresErrorCode(error, "23505")) throw error;
    return ingestParsedReport(input.orgId, actorUserId, parsed, now, input.environment);
  }
}

async function ingestParsedReport(
  orgId: string,
  actorUserId: string,
  parsed: Awaited<ReturnType<typeof parseFeedbackReport>>,
  now: Date,
  environment?: "live" | "test",
): Promise<FeedbackIngestionResult[]> {
  const results: FeedbackIngestionResult[] = [];
  const statements: BatchStatement[] = [];
  const newEventIds: string[] = [];
  const seen = new Set<string>();
  const uniqueMessageIds = [
    ...new Set(parsed.outcomes.map((outcome) => outcome.messageId)),
  ];

  const messageIdChunks = jsonChunks(uniqueMessageIds);
  let messageRows: Array<{
    bcc: string[];
    cc: string[];
    id: string;
    to: string[];
  }> = [];
  let existingRows: Array<{
    classification: FeedbackClassification;
    createdAt: Date;
    eventId: string;
    messageId: string;
    recipient: string;
  }> = [];
  if (messageIdChunks.length > 0) {
    const messageQueries = messageIdChunks.map((chunk) =>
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
            environment === "test" ? eq(messages.environment, "test") : undefined,
            inArray(messages.id, jsonValuesChunk(chunk)),
          ),
        ),
    );
    const existingQueries = messageIdChunks.map((chunk) =>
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
            inArray(feedbackIngestions.messageId, jsonValuesChunk(chunk)),
          ),
        ),
    );
    const queries: BatchStatement[] = [
      ...messageQueries,
      ...existingQueries,
    ];
    const batched = (await db.batch(
      queries as [BatchStatement, ...BatchStatement[]],
    )) as unknown[];
    messageRows = (
      batched.slice(0, messageQueries.length) as Array<typeof messageRows>
    ).flat();
    existingRows = (
      batched.slice(messageQueries.length) as Array<typeof existingRows>
    ).flat();
  }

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

  const actorGuard = hasFeedbackIngestPermissionSql({ actorUserId, orgId });

  for (const { mailedTo, ...reported } of parsed.outcomes) {
    const recipients = recipientSetsByMessageId.get(reported.messageId);
    // Mail that was forwarded fails at an address that PaperBoy never wrote to.
    const outcome =
      mailedTo && recipients?.has(mailedTo) ? { ...reported, recipient: mailedTo } : reported;
    const dedupKey = `${outcome.messageId}\0${outcome.recipient}\0${outcome.classification}`;
    if (seen.has(dedupKey)) {
      continue;
    }
    seen.add(dedupKey);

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
      onlyIf: actorGuard,
      type: outcome.classification === "complaint" ? "complained" : "bounced",
    });
    statements.push(...event.statements);
    newEventIds.push(event.eventId);

    if (addsSuppression(outcome.classification)) {
      const reason =
        outcome.classification === "complaint" ? "complained" : "bounced";
      statements.push(
        db.run(sql`
          insert into ${emailSuppressions}
            (id, org_id, email, reason, created_at, updated_at)
          select ${crypto.randomUUID()}, ${orgId}, ${outcome.recipient},
            ${reason}, ${now.getTime()}, ${now.getTime()}
          from (select 1)
          where ${actorGuard}
          on conflict (org_id, email) do update set
            reason = case when ${emailSuppressions.reason} = 'complained' then 'complained' else ${reason} end,
            updated_at = case when ${emailSuppressions.reason} = 'complained' and ${reason} != 'complained' then ${emailSuppressions.updatedAt} else ${now.getTime()} end
        `),
      );
    }

    statements.push(
      db.run(sql`
        insert into ${feedbackIngestions}
          (id, org_id, message_id, event_id, recipient, classification, status, report_sha256, created_at)
        select ${crypto.randomUUID()}, ${orgId}, ${outcome.messageId},
          ${event.eventId}, ${outcome.recipient}, ${outcome.classification},
          ${outcome.status}, ${parsed.reportSha256}, ${now.getTime()}
        from (select 1)
        where ${actorGuard}
      `),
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
    const writeResults = await db.batch([
      membershipQuery({ actorUserId, orgId }),
      ...statements,
    ] as [BatchStatement, ...BatchStatement[]]);
    const [writeMembership] = writeResults[0] as Array<{ role: string }>;
    assertFeedbackActor(writeMembership);
    requestEventWebhookJobs(newEventIds);
  }

  return results;
}
