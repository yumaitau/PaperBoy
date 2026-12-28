import { createHash } from "node:crypto";
import { and, eq, inArray, sql } from "drizzle-orm";
import { db } from "@/db";
import {
  emailSuppressions,
  events,
  messages,
  orgMembers,
  providerEventIngestions,
} from "@/db/schema";
import {
  isOrgRole,
  requirePermission,
  rolesWithPermission,
} from "@/lib/authorization";
import { AWS_SES_MAX_EVENT_BYTES, mapAwsSesEvent } from "@/lib/aws-ses-adapter";
import { jsonChunks, jsonValuesChunk } from "@/lib/d1-bulk";
import { normalizeEmailAddress } from "@/lib/email-core";
import { requestEventWebhookJobs } from "@/lib/job-queue";
import { withinJsonByteLimit } from "@/lib/json-bounds";
import { messageEventStatements } from "@/lib/message-events";
import { isPostgresErrorCode } from "@/lib/postgres-errors";
import { OutboundProviderEventError } from "@/lib/outbound-provider-event-core";
import type {
  LiveOutboundProvider,
  OutboundProviderEvent,
} from "@/lib/outbound-provider-core";

export type OutboundProviderEventIngestionResult = {
  createdAt: Date;
  eventId: string;
  messageId: string;
  provider: LiveOutboundProvider;
  providerEventId: string;
  replayed: boolean;
  suppressionCount: number;
  type: OutboundProviderEvent["type"];
};

export { OutboundProviderEventError } from "@/lib/outbound-provider-event-core";

type BatchStatement = Parameters<typeof db.batch>[0][number];

type IngestInput = {
  now?: Date;
  orgId: string;
  payload: unknown;
  provider: LiveOutboundProvider;
};

function serializedPayload(payload: unknown): {
  payloadSha256: string;
} {
  if (!withinJsonByteLimit(payload, AWS_SES_MAX_EVENT_BYTES)) {
    throw new OutboundProviderEventError("INVALID_EVENT");
  }
  let encoded: string;
  try {
    encoded = JSON.stringify(payload);
  } catch {
    throw new OutboundProviderEventError("INVALID_EVENT");
  }
  if (
    !encoded ||
    Buffer.byteLength(encoded, "utf8") > AWS_SES_MAX_EVENT_BYTES
  ) {
    throw new OutboundProviderEventError("INVALID_EVENT");
  }
  return {
    payloadSha256: createHash("sha256").update(encoded).digest("hex"),
  };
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

function assertActorRole(membership: { role: string } | undefined): void {
  if (!membership || !isOrgRole(membership.role)) {
    throw new OutboundProviderEventError("MEMBERSHIP_REQUIRED");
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

async function requireActor(input: {
  actorUserId: string | null;
  orgId: string;
}): Promise<void> {
  if (!input.actorUserId) {
    throw new OutboundProviderEventError("MEMBERSHIP_REQUIRED");
  }
  const [membership] = await membershipQuery({
    actorUserId: input.actorUserId,
    orgId: input.orgId,
  });
  assertActorRole(membership);
}

function mappedEvents(input: IngestInput, receivedAt: Date) {
  if (input.provider !== "aws-ses") {
    throw new OutboundProviderEventError("UNSUPPORTED_PROVIDER");
  }
  try {
    const mapped = mapAwsSesEvent({ payload: input.payload, receivedAt });
    if (mapped.length < 1 || mapped.length > 50) {
      throw new OutboundProviderEventError("INVALID_EVENT");
    }
    return mapped;
  } catch (error) {
    if (error instanceof OutboundProviderEventError) throw error;
    throw new OutboundProviderEventError("INVALID_EVENT");
  }
}

function safeOccurredAt(occurredAt: Date, receivedAt: Date): Date {
  const delta = occurredAt.getTime() - receivedAt.getTime();
  return Number.isFinite(delta) &&
    delta <= 5 * 60 * 1000 &&
    delta >= -30 * 24 * 60 * 60 * 1000
    ? occurredAt
    : receivedAt;
}

function receiptTime(now: Date | undefined): Date {
  return now instanceof Date && Number.isFinite(now.getTime()) ? now : new Date();
}

async function ingest(input: IngestInput & { actorUserId?: string | null }) {
  const now = receiptTime(input.now);
  return ingestMappedProviderEvents({ ...input, mapped: mappedEvents(input, now), now });
}

/**
 * Store events that a trusted caller has already mapped and matched to an
 * organization, such as the queue consumer for Cloudflare Email Service.
 */
export async function ingestMappedProviderEvents(
  input: IngestInput & { actorUserId?: string | null; mapped: OutboundProviderEvent[] },
): Promise<OutboundProviderEventIngestionResult[]> {
  const { mapped } = input;
  const receivedAt = receiptTime(input.now);
  const { payloadSha256 } = serializedPayload(input.payload);

  // D1 has no interactive transactions or row locks: reads first, then each new
  // event (+ webhook fan-out), its suppressions and its ingestion row commit
  // in one batch. A concurrent duplicate trips the provider-event unique index,
  // rolling back the batch; the retry reads the winner's rows as replays.
  try {
    return await ingestMapped(input, receivedAt, payloadSha256, mapped);
  } catch (error) {
    if (!isPostgresErrorCode(error, "23505")) throw error;
    return ingestMapped(input, receivedAt, payloadSha256, mapped);
  }
}

async function ingestMapped(
  input: IngestInput & { actorUserId?: string | null },
  receivedAt: Date,
  payloadSha256: string,
  mapped: OutboundProviderEvent[],
): Promise<OutboundProviderEventIngestionResult[]> {
  const statements: BatchStatement[] = [];
  const results: OutboundProviderEventIngestionResult[] = [];
  const newEventIds: string[] = [];
  const seenProviderEventIds = new Map<string, OutboundProviderEventIngestionResult>();

  const providerEventIds = [
    ...new Set(
      mapped.map(
        (providerEvent, index) =>
          providerEvent.providerEventId ?? `${payloadSha256}:${index}`,
      ),
    ),
  ];
  const messageIds = [
    ...new Set(
      mapped
        .map((providerEvent) => providerEvent.messageId)
        .filter((id): id is string => Boolean(id)),
    ),
  ];
  const providerMessageIds = [
    ...new Set(
      mapped
        .filter((providerEvent) => !providerEvent.messageId && providerEvent.providerMessageId)
        .map((providerEvent) => providerEvent.providerMessageId as string),
    ),
  ];

  type ExistingIngestionRow = {
    createdAt: Date;
    eventId: string;
    messageId: string;
    payloadSha256: string;
    providerEventId: string;
    suppressionCount: number;
    type: string;
  };
  type CandidateMessageRow = {
    bcc: string[];
    cc: string[];
    id: string;
    providerMessageId: string | null;
    status: string;
    to: string[];
  };

  const providerEventIdChunks = jsonChunks(providerEventIds);
  const messageIdChunks = jsonChunks(messageIds);
  const providerMessageIdChunks = jsonChunks(providerMessageIds);

  const existingQueries = providerEventIdChunks.map((chunk) =>
    db
      .select({
        createdAt: providerEventIngestions.createdAt,
        eventId: providerEventIngestions.eventId,
        messageId: providerEventIngestions.messageId,
        payloadSha256: providerEventIngestions.payloadSha256,
        providerEventId: providerEventIngestions.providerEventId,
        suppressionCount: providerEventIngestions.suppressionCount,
        type: events.type,
      })
      .from(providerEventIngestions)
      .innerJoin(events, eq(events.id, providerEventIngestions.eventId))
      .where(
        and(
          eq(providerEventIngestions.orgId, input.orgId),
          eq(providerEventIngestions.provider, input.provider),
          inArray(
            providerEventIngestions.providerEventId,
            jsonValuesChunk(chunk),
          ),
        ),
      ),
  );
  const messageByIdQueries = messageIdChunks.map((chunk) =>
    db
      .select({
        bcc: messages.bcc,
        cc: messages.cc,
        id: messages.id,
        providerMessageId: messages.providerMessageId,
        status: messages.status,
        to: messages.to,
      })
      .from(messages)
      .where(
        and(
          eq(messages.orgId, input.orgId),
          eq(messages.outboundProvider, input.provider),
          inArray(messages.id, jsonValuesChunk(chunk)),
        ),
      ),
  );
  const messageByProviderIdQueries = providerMessageIdChunks.map((chunk) =>
    db
      .select({
        bcc: messages.bcc,
        cc: messages.cc,
        id: messages.id,
        providerMessageId: messages.providerMessageId,
        status: messages.status,
        to: messages.to,
      })
      .from(messages)
      .where(
        and(
          eq(messages.orgId, input.orgId),
          eq(messages.outboundProvider, input.provider),
          inArray(messages.providerMessageId, jsonValuesChunk(chunk)),
        ),
      ),
  );

  const readQueries: BatchStatement[] = [
    ...existingQueries,
    ...messageByIdQueries,
    ...messageByProviderIdQueries,
  ];
  const readResults = (await db.batch(
    readQueries as [BatchStatement, ...BatchStatement[]],
  )) as unknown[];

  const existingEnd = existingQueries.length;
  const byIdEnd = existingEnd + messageByIdQueries.length;
  const existingRows = (
    readResults.slice(0, existingEnd) as ExistingIngestionRow[][]
  ).flat();
  const messageRowsById = (
    readResults.slice(existingEnd, byIdEnd) as CandidateMessageRow[][]
  ).flat();
  const messageRowsByProviderId = (
    readResults.slice(byIdEnd) as CandidateMessageRow[][]
  ).flat();

  const existingByEventId = new Map(
    existingRows.map((row) => [row.providerEventId, row]),
  );
  const messagesById = new Map(messageRowsById.map((row) => [row.id, row]));
  const messagesByProviderMessageId = new Map<string, CandidateMessageRow[]>();
  for (const row of messageRowsByProviderId) {
    if (!row.providerMessageId) continue;
    const list = messagesByProviderMessageId.get(row.providerMessageId);
    if (list) list.push(row);
    else messagesByProviderMessageId.set(row.providerMessageId, [row]);
  }

  const actorGuard = input.actorUserId
    ? hasFeedbackIngestPermissionSql({
        actorUserId: input.actorUserId,
        orgId: input.orgId,
      })
    : undefined;

  for (const [index, providerEvent] of mapped.entries()) {
    const providerEventId =
      providerEvent.providerEventId ?? `${payloadSha256}:${index}`;
    const alreadyQueued = seenProviderEventIds.get(providerEventId);
    if (alreadyQueued) {
      results.push({ ...alreadyQueued, replayed: true });
      continue;
    }
    const existing = existingByEventId.get(providerEventId);
    if (existing) {
      if (existing.payloadSha256 !== payloadSha256) {
        throw new OutboundProviderEventError("INVALID_EVENT");
      }
      if (
        existing.type !== "bounced" &&
        existing.type !== "complained" &&
        existing.type !== "deferred" &&
        existing.type !== "delivered"
      ) {
        throw new OutboundProviderEventError("INVALID_EVENT");
      }
      results.push({
        createdAt: existing.createdAt,
        eventId: existing.eventId,
        messageId: existing.messageId,
        provider: input.provider,
        providerEventId,
        replayed: true,
        suppressionCount: existing.suppressionCount,
        type: existing.type,
      });
      continue;
    }

    let candidates: CandidateMessageRow[];
    if (providerEvent.messageId) {
      const found = messagesById.get(providerEvent.messageId);
      candidates = found ? [found] : [];
    } else if (providerEvent.providerMessageId) {
      candidates =
        messagesByProviderMessageId.get(providerEvent.providerMessageId) ?? [];
    } else {
      throw new OutboundProviderEventError("NO_MATCHING_MESSAGE");
    }
    if (
      candidates.length === 1 &&
      providerEvent.messageId &&
      candidates[0].id === providerEvent.messageId &&
      candidates[0].providerMessageId === null &&
      (candidates[0].status === "sending" || candidates[0].status === "queued")
    ) {
      throw new OutboundProviderEventError("MESSAGE_DELIVERY_PENDING");
    }
    // A signed event that names our own message is about it whatever the provider's
    // ID. If an answer was lost, the message was sent twice, and only the ID of the
    // second copy is known, but people complain about either.
    if (
      candidates.length !== 1 ||
      !providerEvent.providerMessageId ||
      (!providerEvent.messageId &&
        candidates[0].providerMessageId !== providerEvent.providerMessageId)
    ) {
      throw new OutboundProviderEventError("NO_MATCHING_MESSAGE");
    }
    const message = candidates[0];
    const recipientSet = new Set(
      [...message.to, ...message.cc, ...message.bcc].flatMap(
        (recipient) => normalizeEmailAddress(recipient) ?? [],
      ),
    );
    const seenSuppressions = new Set<string>();
    const reported = providerEvent.suppressions ?? [];
    // Mail that was forwarded bounces at an address that PaperBoy never wrote to.
    // With one recipient there is no doubt whose it was.
    const [only] = recipientSet;
    const forwarded =
      recipientSet.size === 1 &&
      reported.length > 0 &&
      reported.every(({ email }) => !recipientSet.has(email));
    const suppressions = (
      forwarded ? reported.map((suppression) => ({ ...suppression, email: only! })) : reported
    ).filter(
      (suppression) => {
        if (
          !recipientSet.has(suppression.email) ||
          seenSuppressions.has(suppression.email)
        ) {
          return false;
        }
        seenSuppressions.add(suppression.email);
        return true;
      },
    );
    const occurredAt = safeOccurredAt(providerEvent.occurredAt, receivedAt);
    const event = messageEventStatements({
      createdAt: occurredAt,
      data: {
        ...providerEvent.data,
        suppression_count: suppressions.length,
      },
      messageId: message.id,
      ...(actorGuard ? { onlyIf: actorGuard } : {}),
      type: providerEvent.type,
    });
    statements.push(...event.statements);
    newEventIds.push(event.eventId);

    for (const suppression of suppressions) {
      if (actorGuard) {
        statements.push(
          db.run(sql`
            insert into ${emailSuppressions}
              (id, org_id, email, reason, created_at, updated_at)
            select ${crypto.randomUUID()}, ${input.orgId}, ${suppression.email},
              ${suppression.reason}, ${occurredAt.getTime()}, ${occurredAt.getTime()}
            from (select 1)
            where ${actorGuard}
            on conflict (org_id, email) do update set
              reason = case when ${emailSuppressions.reason} = 'complained' then 'complained' else ${suppression.reason} end,
              updated_at = case when ${emailSuppressions.reason} = 'complained' and ${suppression.reason} != 'complained' then ${emailSuppressions.updatedAt} else ${occurredAt.getTime()} end
          `),
        );
      } else {
        statements.push(
          db
            .insert(emailSuppressions)
            .values({
              createdAt: occurredAt,
              email: suppression.email,
              orgId: input.orgId,
              reason: suppression.reason,
              updatedAt: occurredAt,
            })
            .onConflictDoUpdate({
              set: {
                reason: sql`case when ${emailSuppressions.reason} = 'complained' then 'complained' else ${suppression.reason} end`,
                updatedAt: sql`case when ${emailSuppressions.reason} = 'complained' and ${suppression.reason} != 'complained' then ${emailSuppressions.updatedAt} else ${occurredAt.getTime()} end`,
              },
              target: [emailSuppressions.orgId, emailSuppressions.email],
            }),
        );
      }
    }

    if (actorGuard) {
      statements.push(
        db.run(sql`
          insert into ${providerEventIngestions}
            (id, org_id, provider, provider_event_id, message_id, event_id, payload_sha256, suppression_count, created_at)
          select ${crypto.randomUUID()}, ${input.orgId}, ${input.provider},
            ${providerEventId}, ${message.id}, ${event.eventId},
            ${payloadSha256}, ${suppressions.length}, ${receivedAt.getTime()}
          from (select 1)
          where ${actorGuard}
        `),
      );
    } else {
      statements.push(
        db.insert(providerEventIngestions).values({
          createdAt: receivedAt,
          eventId: event.eventId,
          messageId: message.id,
          orgId: input.orgId,
          payloadSha256,
          provider: input.provider,
          providerEventId,
          suppressionCount: suppressions.length,
        }),
      );
    }
    const createdResult: OutboundProviderEventIngestionResult = {
      createdAt: receivedAt,
      eventId: event.eventId,
      messageId: message.id,
      provider: input.provider,
      providerEventId,
      replayed: false,
      suppressionCount: suppressions.length,
      type: providerEvent.type,
    };
    seenProviderEventIds.set(providerEventId, createdResult);
    results.push(createdResult);
  }
  if (statements.length > 0) {
    if (input.actorUserId) {
      const writeResults = await db.batch([
        membershipQuery({ actorUserId: input.actorUserId, orgId: input.orgId }),
        ...statements,
      ] as [BatchStatement, ...BatchStatement[]]);
      const [writeMembership] = writeResults[0] as Array<{ role: string }>;
      assertActorRole(writeMembership);
    } else {
      await db.batch(statements as [BatchStatement, ...BatchStatement[]]);
    }
    requestEventWebhookJobs(newEventIds);
  }
  return results;
}

export async function ingestOutboundProviderEvent(
  input: IngestInput & { actorUserId: string | null },
): Promise<OutboundProviderEventIngestionResult[]> {
  await requireActor(input);
  return ingest(input);
}

export function ingestVerifiedOutboundProviderEvent(
  input: IngestInput,
): Promise<OutboundProviderEventIngestionResult[]> {
  return ingest(input);
}
