import { and, asc, eq, sql, type SQL } from "drizzle-orm";
import { db } from "@/db";
import {
  events,
  messageAttachments,
  messages,
  nextEventSequence,
  webhookDeliveries,
  webhookEndpoints,
} from "@/db/schema";
import { requestEventWebhookJobs } from "@/lib/job-queue";
import {
  requireMessageEventAllowed,
  type MessageEventRecord,
  type MessageEventType,
} from "@/lib/message-event-core";
import {
  assertMessageRead,
  MESSAGE_ID_PATTERN,
  messageReadMembershipQuery,
  requireMessageRead,
  statusRecordFromRow,
  statusSelection,
  type MessageDeliveryStatusRecord,
} from "@/lib/message-statuses";
import { MessageStatusError } from "@/lib/message-status-core";
import { publicMessageContent } from "@/lib/organization-invite-content";

export type MessageAttachmentMetadata = {
  contentId: string | null;
  contentType: string;
  filename: string;
  id: string;
  position: number;
  size: number;
};

export type MessageDetailRecord = MessageDeliveryStatusRecord & {
  attachments: MessageAttachmentMetadata[];
  bcc: string[];
  cc: string[];
  clickTrackingEnabled: boolean;
  from: string;
  headers: Record<string, string>;
  html: string | null;
  openTrackingEnabled: boolean;
  subject: string;
  tags: { name: string; value: string }[];
  text: string | null;
  to: string[];
};

type MessageReadContext = {
  actorUserId: string | null;
  environment: "live" | "test";
  messageId: string;
  orgId: string;
};

function eventFromRow(row: typeof events.$inferSelect): MessageEventRecord {
  return {
    createdAt: row.createdAt,
    data: row.data,
    id: row.id,
    messageId: row.messageId,
    sequence: row.sequence,
    type: row.type,
  };
}

type BatchStatement = Parameters<typeof db.batch>[0][number];

const RANDOM_UUID = sql`lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' ||
  substr(hex(randomblob(2)), 2) || '-' ||
  substr('89ab', 1 + (random() & 3), 1) ||
  substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6)))`;

/** One delivery of each event that `which` picks for every enabled endpoint of its organisation. */
function webhooksForEvents(createdAt: Date, type: MessageEventType, which: SQL): BatchStatement {
  const at = createdAt.getTime();
  return db.run(sql`
    insert into ${webhookDeliveries}
      (id, org_id, endpoint_id, event_id, url, encrypted_secret, body, status,
       attempt_count, next_attempt_at, created_at, updated_at)
    select ${RANDOM_UUID}, ${webhookEndpoints.orgId}, ${webhookEndpoints.id}, ${events.id},
           ${webhookEndpoints.url}, ${webhookEndpoints.encryptedSecret},
           json_object(
             'created_at', ${createdAt.toISOString()},
             'data', json_object(
               'email_id', ${messages.id},
               'environment', case when ${messages.environment} = 'live' then 'live' else 'test' end
             ),
             'type', ${`email.${type}`}
           ),
           'queued', 0, ${at}, ${at}, ${at}
    from ${events}
    join ${messages} on ${messages.id} = ${events.messageId}
    join ${webhookEndpoints} on ${webhookEndpoints.orgId} = ${messages.orgId}
    where ${webhookEndpoints.enabled} = 1 and ${which}
    on conflict do nothing
  `);
}

/**
 * Build the D1 statements that record one message event and fan it out to the
 * organisation's enabled webhook endpoints. The caller runs them inside its own
 * `db.batch([...])` so the event, its webhook deliveries and the caller's state
 * change commit atomically (D1 has no interactive transactions).
 *
 * Webhook rows are written with INSERT ... SELECT, so the endpoint set is read
 * inside the same atomic batch rather than before it.
 */
export function messageEventStatements(input: {
  createdAt?: Date;
  data?: Record<string, unknown>;
  eventId?: string;
  messageId: string;
  type: MessageEventType;
  /** Only write when this SQL predicate over `messages` holds (e.g. a status guard). */
  onlyIf?: SQL;
}): { eventId: string; createdAt: Date; statements: [BatchStatement, ...BatchStatement[]] } {
  const eventId = input.eventId ?? crypto.randomUUID();
  const createdAt = input.createdAt ?? new Date();
  const data = JSON.stringify(input.data ?? {});
  const guard = input.onlyIf ? sql`and ${input.onlyIf}` : sql``;
  const sequence = nextEventSequence();

  const insertEvent = db.run(sql`
    insert into ${events} (id, sequence, message_id, type, data, created_at)
    select ${eventId}, ${sequence}, ${messages.id}, ${input.type}, ${data}, ${createdAt.getTime()}
    from ${messages}
    where ${messages.id} = ${input.messageId} ${guard}
  `);

  const insertWebhooks = webhooksForEvents(createdAt, input.type, sql`${events.id} = ${eventId}`);

  return { createdAt, eventId, statements: [insertEvent, insertWebhooks] };
}

/**
 * The same for many messages at once: one event for each of `messageIds` that the
 * predicate holds for. `createdAt` must be the time of this very change, as it is
 * what tells these events from older ones of the same type.
 */
export function manyMessageEventStatements(input: {
  createdAt: Date;
  messageIds: string[];
  onlyIf: SQL;
  type: MessageEventType;
}): [BatchStatement, BatchStatement] {
  const ids = sql`(select value from json_each(${JSON.stringify(input.messageIds)}))`;
  const createdAt = input.createdAt.getTime();
  return [
    db.run(sql`
      insert into ${events} (id, sequence, message_id, type, data, created_at)
      select ${RANDOM_UUID}, ${nextEventSequence()}, ${messages.id}, ${input.type}, '{}', ${createdAt}
      from ${messages}
      where ${messages.id} in ${ids} and ${input.onlyIf}
        and not exists (select 1 from ${events}
          where ${events.messageId} = ${messages.id} and ${events.type} = ${input.type}
            and ${events.createdAt} = ${createdAt})
    `),
    webhooksForEvents(
      input.createdAt,
      input.type,
      sql`${events.messageId} in ${ids} and ${events.type} = ${input.type} and ${events.createdAt} = ${createdAt}`,
    ),
  ];
}

/** Load an event written by `messageEventStatements`, or null if its guard skipped it. */
export async function loadMessageEvent(
  eventId: string,
): Promise<MessageEventRecord | null> {
  const [row] = await db.select().from(events).where(eq(events.id, eventId)).limit(1);
  return row ? eventFromRow(row) : null;
}

/** Record one event (and its webhook fan-out) atomically. */
export async function insertMessageEvent(input: {
  createdAt?: Date;
  data?: Record<string, unknown>;
  messageId: string;
  type: MessageEventType;
}): Promise<MessageEventRecord> {
  const built = messageEventStatements(input);
  const results = await db.batch([
    ...built.statements,
    db.select().from(events).where(eq(events.id, built.eventId)).limit(1),
  ]);
  const rows = results[results.length - 1] as Array<typeof events.$inferSelect>;
  const event = rows[0] ? eventFromRow(rows[0]) : null;
  if (!event) {
    throw new Error("Message event insert returned no row.");
  }
  requestEventWebhookJobs([event.id]);
  return event;
}

export const messageDetailSelection = {
  ...statusSelection,
  bcc: messages.bcc,
  cc: messages.cc,
  clickTrackingEnabled: messages.clickTrackingEnabled,
  from: messages.from,
  headers: messages.headers,
  html: messages.html,
  openTrackingEnabled: messages.openTrackingEnabled,
  subject: messages.subject,
  tags: messages.tags,
  text: messages.textBody,
  to: messages.to,
};

export const messageAttachmentSelection = {
  contentId: messageAttachments.contentId,
  contentType: messageAttachments.contentType,
  filename: messageAttachments.filename,
  id: messageAttachments.id,
  position: messageAttachments.position,
  size: messageAttachments.byteSize,
};

export function messageDetailFromRows(
  message: Parameters<typeof statusRecordFromRow>[0] & {
    bcc: string[];
    cc: string[];
    clickTrackingEnabled: boolean;
    from: string;
    headers: Record<string, string>;
    html: string | null;
    openTrackingEnabled: boolean;
    subject: string;
    tags: { name: string; value: string }[];
    text: string | null;
    to: string[];
  },
  attachments: MessageAttachmentMetadata[],
): MessageDetailRecord {
  const delivery = statusRecordFromRow(message);
  return {
    ...delivery,
    attachments,
    bcc: message.bcc,
    cc: message.cc,
    clickTrackingEnabled: message.clickTrackingEnabled,
    from: message.from,
    headers: message.headers,
    openTrackingEnabled: message.openTrackingEnabled,
    subject: message.subject,
    tags: message.tags,
    to: message.to,
    ...publicMessageContent(message),
  };
}

/**
 * Authorize messages.read for the actor, then load a message in the requested
 * organization/environment with ordered attachment metadata, not stored bytes.
 * Includes sensitive recipient fields and tags; invitation bodies are redacted.
 * Propagate membership/permission errors and MESSAGE_NOT_FOUND for unavailable
 * or out-of-scope messages.
 */
export async function getMessageDetail(
  input: MessageReadContext,
): Promise<MessageDetailRecord> {
  if (!input.actorUserId) {
    throw new MessageStatusError("MEMBERSHIP_REQUIRED");
  }
  if (!MESSAGE_ID_PATTERN.test(input.messageId)) {
    await requireMessageRead(input);
    throw new MessageStatusError("MESSAGE_NOT_FOUND");
  }

  const [[membership], rows, attachments] = await db.batch([
    messageReadMembershipQuery({
      actorUserId: input.actorUserId,
      orgId: input.orgId,
    }),
    db
      .select(messageDetailSelection)
      .from(messages)
      .where(
        and(
          eq(messages.id, input.messageId),
          eq(messages.orgId, input.orgId),
          eq(messages.environment, input.environment),
        ),
      )
      .limit(1),
    db
      .select(messageAttachmentSelection)
      .from(messageAttachments)
      .where(eq(messageAttachments.messageId, input.messageId))
      .orderBy(asc(messageAttachments.position)),
  ]);
  assertMessageRead(membership);
  const [message] = rows;

  if (!message) {
    throw new MessageStatusError("MESSAGE_NOT_FOUND");
  }

  return messageDetailFromRows(message, attachments);
}

/**
 * Authorize messages.read once, load a tenant-scoped message (optionally
 * filtered by environment), then fetch its attachment metadata and ordered
 * event timeline in parallel. Avoids repeating membership and message reads in
 * console detail drawers.
 */
export async function getMessageDetailWithEvents(input: {
  actorUserId: string | null;
  environment?: "live" | "test";
  messageId: string;
  orgId: string;
}): Promise<{ events: MessageEventRecord[]; message: MessageDetailRecord }> {
  if (!input.actorUserId) {
    throw new MessageStatusError("MEMBERSHIP_REQUIRED");
  }
  if (!MESSAGE_ID_PATTERN.test(input.messageId)) {
    await requireMessageRead(input);
    throw new MessageStatusError("MESSAGE_NOT_FOUND");
  }

  const [[membership], [message], attachments, eventRows] = await db.batch([
    messageReadMembershipQuery({
      actorUserId: input.actorUserId,
      orgId: input.orgId,
    }),
    db
      .select({
        ...statusSelection,
        bcc: messages.bcc,
        cc: messages.cc,
        clickTrackingEnabled: messages.clickTrackingEnabled,
        from: messages.from,
        headers: messages.headers,
        html: messages.html,
        openTrackingEnabled: messages.openTrackingEnabled,
        subject: messages.subject,
        tags: messages.tags,
        text: messages.textBody,
        to: messages.to,
      })
      .from(messages)
      .where(
        and(
          eq(messages.id, input.messageId),
          eq(messages.orgId, input.orgId),
          input.environment
            ? eq(messages.environment, input.environment)
            : undefined,
        ),
      )
      .limit(1),
    db
      .select({
        contentId: messageAttachments.contentId,
        contentType: messageAttachments.contentType,
        filename: messageAttachments.filename,
        id: messageAttachments.id,
        position: messageAttachments.position,
        size: messageAttachments.byteSize,
      })
      .from(messageAttachments)
      .where(eq(messageAttachments.messageId, input.messageId))
      .orderBy(asc(messageAttachments.position)),
    db
      .select()
      .from(events)
      .where(eq(events.messageId, input.messageId))
      .orderBy(asc(events.createdAt), asc(events.sequence)),
  ]);
  assertMessageRead(membership);

  if (!message) {
    throw new MessageStatusError("MESSAGE_NOT_FOUND");
  }

  const delivery = statusRecordFromRow(message);
  return {
    events: eventRows.map(eventFromRow),
    message: {
      ...delivery,
      attachments,
      bcc: message.bcc,
      cc: message.cc,
      clickTrackingEnabled: message.clickTrackingEnabled,
      from: message.from,
      headers: message.headers,
      openTrackingEnabled: message.openTrackingEnabled,
      subject: message.subject,
      tags: message.tags,
      to: message.to,
      ...publicMessageContent(message),
    },
  };
}

export async function listMessageEvents(
  input: MessageReadContext,
): Promise<MessageEventRecord[]> {
  if (!input.actorUserId) {
    throw new MessageStatusError("MEMBERSHIP_REQUIRED");
  }
  if (!MESSAGE_ID_PATTERN.test(input.messageId)) {
    await requireMessageRead(input);
    throw new MessageStatusError("MESSAGE_NOT_FOUND");
  }

  const [[membership], [message], rows] = await db.batch([
    messageReadMembershipQuery({
      actorUserId: input.actorUserId,
      orgId: input.orgId,
    }),
    db
      .select({ id: messages.id })
      .from(messages)
      .where(
        and(
          eq(messages.id, input.messageId),
          eq(messages.orgId, input.orgId),
          eq(messages.environment, input.environment),
        ),
      )
      .limit(1),
    db
      .select()
      .from(events)
      .where(eq(events.messageId, input.messageId))
      .orderBy(asc(events.createdAt), asc(events.sequence)),
  ]);
  assertMessageRead(membership);
  if (!message) {
    throw new MessageStatusError("MESSAGE_NOT_FOUND");
  }

  return rows.map(eventFromRow);
}

export async function recordMessageEvent(input: {
  createdAt?: Date;
  data?: Record<string, unknown>;
  messageId: string;
  type: MessageEventType;
}): Promise<MessageEventRecord> {
  const isTrackingEvent =
    input.type === "opened" || input.type === "clicked";
  const existingTrackingEventQuery = () =>
    db
      .select()
      .from(events)
      .where(
        and(eq(events.messageId, input.messageId), eq(events.type, input.type)),
      )
      .limit(1);
  const findExistingTrackingEvent = async () => {
    const [row] = await existingTrackingEventQuery();
    return row ? eventFromRow(row) : null;
  };
  const messageQuery = db
    .select({
      clickTrackingEnabled: messages.clickTrackingEnabled,
      openTrackingEnabled: messages.openTrackingEnabled,
    })
    .from(messages)
    .where(eq(messages.id, input.messageId))
    .limit(1);

  let message:
    | { clickTrackingEnabled: boolean; openTrackingEnabled: boolean }
    | undefined;
  let existingTrackingEvent: MessageEventRecord | null = null;
  if (isTrackingEvent) {
    const [[foundMessage], [existingRow]] = await db.batch([
      messageQuery,
      existingTrackingEventQuery(),
    ]);
    message = foundMessage;
    existingTrackingEvent = existingRow ? eventFromRow(existingRow) : null;
  } else {
    [message] = await messageQuery;
  }

  if (!message) {
    throw new MessageStatusError("MESSAGE_NOT_FOUND");
  }

  requireMessageEventAllowed({
    clickTrackingEnabled: message.clickTrackingEnabled,
    openTrackingEnabled: message.openTrackingEnabled,
    type: input.type,
  });

  if (isTrackingEvent) {
    // The partial unique index events_message_id_{opened,clicked}_unique makes
    // the insert idempotent under concurrency; a losing writer reads the winner.
    if (existingTrackingEvent) return existingTrackingEvent;
    try {
      return await insertMessageEvent(input);
    } catch (error) {
      const raced = await findExistingTrackingEvent();
      if (raced) return raced;
      throw error;
    }
  }

  return insertMessageEvent(input);
}
