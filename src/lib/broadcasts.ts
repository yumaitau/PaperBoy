import { createHash } from "node:crypto";
import {
  and,
  asc,
  count,
  desc,
  eq,
  exists,
  getTableColumns,
  gt,
  inArray,
  isNotNull,
  isNull,
  lte,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import { db } from "@/db";
import {
  apiKeys,
  broadcastRecipients,
  broadcasts,
  contacts,
  emailSuppressions,
  events,
  messages,
  orgMembers,
} from "@/db/schema";
import type { ApiKeyPrincipal } from "@/lib/api-key-auth";
import { AudienceError } from "@/lib/audience-core";
import { getActiveAudienceContacts, type AudienceRecipient } from "@/lib/audiences";
import {
  can,
  isKeyScopeGranted,
  isOrgRole,
  requirePermission,
  rolesWithPermission,
  type KeyScopes,
  type OrgPermission,
} from "@/lib/authorization";
import {
  BROADCAST_RECIPIENT_STATUSES,
  UNREACHED_RECIPIENT_STATUSES,
  BroadcastError,
  parseCreateBroadcastInput,
  parseStrictRfc3339,
  parseUpdateBroadcastInput,
  requireBroadcastVariables,
  sameLines,
  type BroadcastHoldReason,
  type BroadcastRecipientStatus,
  type BroadcastStatus,
  BroadcastLeaseLostError,
} from "@/lib/broadcast-core";
import { extractHtmlLinks, isTrackableUrl } from "@/lib/click-tracking-core";
import { jsonChunks, jsonValuesChunk, runBatch, type BatchStatement } from "@/lib/d1-bulk";
import { DomainError } from "@/lib/domain-core";
import { EmailError } from "@/lib/email-core";
import {
  queueEmail,
  type BroadcastRecipientLease,
  type MessageQueuePrincipal,
  type QueuedMessageRecord,
} from "@/lib/messages";
import { isPostgresErrorCode } from "@/lib/postgres-errors";
import { containsInsensitive } from "@/lib/postgres-search";
import { OpenTrackingConfigurationError } from "@/lib/open-tracking-core";
import { OutboundProviderConfigurationError } from "@/lib/outbound-provider-configuration";
import { RateLimitConfigurationError, RateLimitError } from "@/lib/rate-limit-core";
import { contentBytes, MAX_ROW_CONTENT_BYTES } from "@/lib/row-size";
import { requestBroadcastJob } from "@/lib/job-queue";
import { BROADCAST_DELETED } from "@/lib/message-status-core";
import { TemplateError, renderTemplateForSend, templateVariablePaths } from "@/lib/template-core";
import { getTemplate, requirePublishedTemplate } from "@/lib/templates";
import {
  createUnsubscribeUrl,
  oneClickUnsubscribeHeaders,
  withUnsubscribeFooter,
} from "@/lib/unsubscribe-core";

export type BroadcastProgress = {
  cancelled: number;
  failed: number;
  pending: number;
  processing: number;
  queued: number;
  suppressed: number;
  total: number;
};

export type BroadcastRecord = {
  cancelledAt: Date | null;
  completedAt: Date | null;
  createdAt: Date;
  environment: "live" | "test";
  from: string;
  id: string;
  name: string;
  pausedAt: Date | null;
  /** Set while PaperBoy, not a person, is holding it back. */
  holdReason: BroadcastHoldReason | null;
  progress: BroadcastProgress;
  scheduledFor: Date | null;
  sourceAudienceId: string | null;
  sourceTemplateId: string | null;
  status: BroadcastStatus;
  templateHtml: string | null;
  templateName: string;
  templateRequiredVariables: string[];
  templateSubject: string;
  templateText: string | null;
  updatedAt: Date;
};

/** A broadcast without its content, which can be megabytes and lists never show. */
export type BroadcastSummary = Omit<BroadcastRecord, "templateHtml" | "templateText">;

export type BroadcastPrincipal = Omit<ApiKeyPrincipal, "apiKeyId"> & {
  apiKeyId: string | null;
};

export type BroadcastQueue = (input: {
  allowAttachments?: boolean;
  broadcastRecipient?: BroadcastRecipientLease;
  idempotencyKey?: unknown;
  payload: unknown;
  principal: MessageQueuePrincipal;
}) => Promise<QueuedMessageRecord>;

type UnsubscribeUrl = (contactId: string, email: string) => string;

type ProcessBroadcastDependencies = {
  /** Recipients handled per invocation before re-dispatching the job (default 100). */
  maxRecipientsPerRun?: number;
  now?: () => Date;
  queue?: BroadcastQueue;
  unsubscribeUrl?: UnsubscribeUrl;
};

const broadcastSelection = {
  apiKeyId: broadcasts.apiKeyId,
  cancelledAt: broadcasts.cancelledAt,
  completedAt: broadcasts.completedAt,
  createdAt: broadcasts.createdAt,
  createdByUserId: broadcasts.createdByUserId,
  environment: broadcasts.environment,
  from: broadcasts.from,
  id: broadcasts.id,
  name: broadcasts.name,
  orgId: broadcasts.orgId,
  pausedAt: broadcasts.pausedAt,
  scheduledFor: broadcasts.scheduledFor,
  sourceAudienceId: broadcasts.sourceAudienceId,
  sourceTemplateId: broadcasts.sourceTemplateId,
  status: broadcasts.status,
  templateHtml: broadcasts.templateHtml,
  templateName: broadcasts.templateName,
  templateRequiredVariables: broadcasts.templateRequiredVariables,
  templateSubject: broadcasts.templateSubject,
  templateText: broadcasts.templateText,
  updatedAt: broadcasts.updatedAt,
};
// A crashed worker leaves a reclaimable lease, not a permanent processing state.
const RECIPIENT_LEASE_MS = 5 * 60 * 1000;
const UNAVAILABLE_RETRY_MS = 5 * 60 * 1000;
// One queue job handles a bounded slice, then re-dispatches itself, so a large
// broadcast never runs into Worker/D1 time limits.
const DEFAULT_RECIPIENTS_PER_RUN = 100;
/** Then others in the queue get their turn, and the broadcast goes on in a new job. */
const RUN_TIME_BUDGET_MS = 5_000;
const CLAIM_ATTEMPTS = 5;

const BROADCAST_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function boundedLimit(limit?: number): number {
  return typeof limit === "number" && Number.isFinite(limit)
    ? Math.max(1, Math.min(Math.trunc(limit), 100))
    : 100;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function requireBroadcastId(broadcastId: string): void {
  if (!BROADCAST_ID_PATTERN.test(broadcastId)) {
    throw new BroadcastError("BROADCAST_NOT_FOUND");
  }
}

const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/;
const BROADCAST_CREATE_ROLES = rolesWithPermission("broadcasts.create");
const BROADCAST_CONTROL_ROLES = rolesWithPermission("broadcasts.control");
const BROADCAST_DELETE_ROLES = rolesWithPermission("broadcasts.delete");

function hasBroadcastPermissionSql(
  input: { actorUserId: string; orgId: string },
  roles: readonly string[],
) {
  return exists(
    db
      .select({ one: sql`1` })
      .from(orgMembers)
      .where(
        and(
          eq(orgMembers.orgId, input.orgId),
          eq(orgMembers.userId, input.actorUserId),
          inArray(orgMembers.role, roles),
        ),
      ),
  );
}

function broadcastProgressRowsQuery(broadcastId: string) {
  return db
    .select({
      count: count(),
      status: broadcastRecipients.status,
    })
    .from(broadcastRecipients)
    .where(eq(broadcastRecipients.broadcastId, broadcastId))
    .groupBy(broadcastRecipients.status);
}

function progressFromRows(
  rows: ReadonlyArray<{ count: number; status: BroadcastRecipientStatus }>,
): BroadcastProgress {
  const progress = emptyProgress();
  for (const entry of rows) {
    progress[entry.status] = entry.count;
    progress.total += entry.count;
  }
  return progress;
}

function emptyProgress(): BroadcastProgress {
  return {
    cancelled: 0,
    failed: 0,
    pending: 0,
    processing: 0,
    queued: 0,
    suppressed: 0,
    total: 0,
  };
}

function assertOrganizationRole(
  membership: { role: string } | undefined,
  permission: OrgPermission,
): void {
  if (!membership || !isOrgRole(membership.role)) {
    throw new BroadcastError("MEMBERSHIP_REQUIRED");
  }
  requirePermission(membership.role, permission);
}

function broadcastMembershipQuery(input: { actorUserId: string; orgId: string }) {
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

export async function requireOrganizationPermission(input: {
  actorUserId: string | null;
  orgId: string;
  permission: OrgPermission;
}): Promise<string> {
  if (!input.actorUserId) {
    throw new BroadcastError("MEMBERSHIP_REQUIRED");
  }

  const [membership] = await broadcastMembershipQuery({
    actorUserId: input.actorUserId,
    orgId: input.orgId,
  });

  assertOrganizationRole(membership, input.permission);
  return input.actorUserId;
}

/**
 * PaperBoy leaves its reason on the recipient that is next in line, which is
 * also the first to lose it once the broadcast is sending again.
 */
function holdReasonColumn() {
  const next = db
    .select({ failureCode: broadcastRecipients.failureCode })
    .from(broadcastRecipients)
    .where(
      and(
        eq(broadcastRecipients.broadcastId, broadcasts.id),
        eq(broadcastRecipients.status, "pending"),
      ),
    )
    .orderBy(asc(broadcastRecipients.position))
    .limit(1);
  return sql<BroadcastHoldReason | null>`case ${broadcasts.status} when 'paused' then nullif(${next}, 'sending_unavailable') when 'scheduled' then ${next} end`.as(
    "hold_reason",
  );
}

type HoldableRow = { holdReason?: BroadcastHoldReason | null };

function summaryFromRow(
  row: Omit<typeof broadcasts.$inferSelect, "templateHtml" | "templateText"> & HoldableRow,
  progress: BroadcastProgress,
): BroadcastSummary {
  return {
    cancelledAt: row.cancelledAt,
    completedAt: row.completedAt,
    createdAt: row.createdAt,
    environment: row.environment,
    from: row.from,
    id: row.id,
    name: row.name,
    pausedAt: row.pausedAt,
    holdReason: row.holdReason ?? null,
    progress,
    scheduledFor: row.scheduledFor,
    sourceAudienceId: row.sourceAudienceId,
    sourceTemplateId: row.sourceTemplateId,
    status: row.status,
    templateName: row.templateName,
    templateRequiredVariables: row.templateRequiredVariables,
    templateSubject: row.templateSubject,
    updatedAt: row.updatedAt,
  };
}

function recordFromRow(
  row: typeof broadcasts.$inferSelect & HoldableRow,
  progress: BroadcastProgress,
): BroadcastRecord {
  return {
    ...summaryFromRow(row, progress),
    templateHtml: row.templateHtml,
    templateText: row.templateText,
  };
}

async function readBroadcastRecord(input: {
  orgId: string;
  broadcastId: string;
}): Promise<BroadcastRecord> {
  requireBroadcastId(input.broadcastId);
  const [[row], progressRows] = await db.batch([
    db
      .select({ ...getTableColumns(broadcasts), holdReason: holdReasonColumn() })
      .from(broadcasts)
      .where(
        and(
          eq(broadcasts.id, input.broadcastId),
          eq(broadcasts.orgId, input.orgId),
        ),
      )
      .limit(1),
    broadcastProgressRowsQuery(input.broadcastId),
  ]);

  if (!row) {
    throw new BroadcastError("BROADCAST_NOT_FOUND");
  }

  return recordFromRow(row, progressFromRows(progressRows));
}

function failureCode(error: unknown): string {
  if (error instanceof TemplateError) {
    return error.code === "MISSING_REQUIRED_VARIABLES"
      ? "missing_template_variables"
      : "template_validation_error";
  }

  if (error instanceof EmailError) {
    return error.code === "RECIPIENT_SUPPRESSED"
      ? "recipient_suppressed"
      : "email_validation_error";
  }

  return "queue_error";
}

const runningBroadcast = (broadcastId: string) =>
  sql`exists (select 1 from ${broadcasts} where ${eq(broadcasts.id, broadcastId)} and ${broadcasts.status} = 'running')`;

/**
 * The credential a broadcast sends with. API-key broadcasts act for the key's
 * creator; console broadcasts act for the user who created them.
 */
function broadcastSenderQuery(input: { broadcastId: string; orgId: string }) {
  return broadcastSenders(
    and(eq(broadcasts.id, input.broadcastId), eq(broadcasts.orgId, input.orgId)),
  ).limit(1);
}

function broadcastSenders(which: SQL | undefined) {
  return db
    .select({
      apiKeyId: broadcasts.apiKeyId,
      // The key has columns of these names too, and D1 keeps only one of a kind.
      broadcastEnvironment: sql<"live" | "test">`${broadcasts.environment}`.as("broadcast_environment"),
      broadcastId: sql<string>`${broadcasts.id}`.as("broadcast_id"),
      deletedAt: apiKeys.deletedAt,
      environment: apiKeys.environment,
      expiresAt: apiKeys.expiresAt,
      keyId: apiKeys.id,
      revokedAt: apiKeys.revokedAt,
      role: orgMembers.role,
      scheduledFor: broadcasts.scheduledFor,
      scopes: apiKeys.scopes,
    })
    .from(broadcasts)
    .leftJoin(
      apiKeys,
      and(
        eq(apiKeys.id, broadcasts.apiKeyId),
        eq(apiKeys.orgId, broadcasts.orgId),
      ),
    )
    .leftJoin(
      orgMembers,
      and(
        eq(orgMembers.orgId, broadcasts.orgId),
        eq(
          orgMembers.userId,
          sql`case when ${broadcasts.apiKeyId} is null then ${broadcasts.createdByUserId} else ${apiKeys.createdByUserId} end`,
        ),
      ),
    )
    .where(which);
}

/** When a broadcast needs its sender. A key can work today and have expired by then. */
const whenDue = (scheduledFor: Date | null, now: Date) =>
  scheduledFor && scheduledFor > now ? scheduledFor : now;

/** The key, its scopes and environment, and the member's role must still allow sending. */
function senderMaySend(
  broadcast: { apiKeyId: string | null; environment: "live" | "test" },
  sender: Awaited<ReturnType<typeof broadcastSenderQuery>>[number] | undefined,
  now: Date,
): boolean {
  if (!sender) return false;
  if (broadcast.apiKeyId) {
    if (
      !sender.keyId ||
      sender.deletedAt ||
      sender.revokedAt ||
      (sender.expiresAt && sender.expiresAt <= now) ||
      sender.environment !== broadcast.environment
    ) {
      return false;
    }
    const scopes: KeyScopes =
      sender.scopes === null || sender.scopes === undefined
        ? null
        : Array.isArray(sender.scopes)
          ? (sender.scopes as KeyScopes)
          : [];
    if (!isKeyScopeGranted(scopes, "broadcasts.create")) return false;
  }
  return Boolean(
    sender.role &&
      isOrgRole(sender.role) &&
      can(sender.role, "broadcasts.create"),
  );
}

const recipientSelection = {
  contactId: broadcastRecipients.contactId,
  data: broadcastRecipients.data,
  email: broadcastRecipients.email,
  id: broadcastRecipients.id,
  messageId: broadcastRecipients.messageId,
  position: broadcastRecipients.position,
  status: broadcastRecipients.status,
};

/**
 * The next pending recipient and the next expired lease. These are two lookups
 * because one query with `status = 'pending' or (...)` cannot use the status
 * index: SQLite walks the position index instead, past every recipient already
 * sent, which makes a large broadcast quadratic in rows read.
 */
function claimableRecipientQueries(broadcastId: string, staleBefore: Date) {
  const next = (...conditions: SQL[]) =>
    db
      .select(recipientSelection)
      .from(broadcastRecipients)
      .where(and(eq(broadcastRecipients.broadcastId, broadcastId), ...conditions))
      .orderBy(asc(broadcastRecipients.position))
      .limit(1);
  return [
    next(eq(broadcastRecipients.status, "pending")),
    next(
      eq(broadcastRecipients.status, "processing"),
      lte(broadcastRecipients.updatedAt, staleBefore),
    ),
  ] as const;
}

/**
 * Lease the next recipient. D1 has no row locks, so the claim is one guarded
 * UPDATE: it only succeeds while the recipient is still claimable and the
 * broadcast is still running. A lost race simply re-selects.
 */
async function claimRecipient(input: {
  broadcastId: string;
  orgId: string;
  now: Date;
}) {
  requireBroadcastId(input.broadcastId);
  const staleBefore = new Date(input.now.getTime() - RECIPIENT_LEASE_MS);
  const candidateQueries = claimableRecipientQueries(input.broadcastId, staleBefore);
  const [[broadcast], [sender], ...candidates] = await db.batch([
    db
      .select(broadcastSelection)
      .from(broadcasts)
      .where(
        and(
          eq(broadcasts.id, input.broadcastId),
          eq(broadcasts.orgId, input.orgId),
        ),
      )
      .limit(1),
    broadcastSenderQuery(input),
    ...candidateQueries,
  ]);

  if (!broadcast) {
    throw new BroadcastError("BROADCAST_NOT_FOUND");
  }

  if (broadcast.status !== "running") {
    return null;
  }

  if (!senderMaySend(broadcast, sender, input.now)) {
    const [[next]] = candidates;
    await db.batch([
      db
        .update(broadcastRecipients)
        .set({ failureCode: "sender_not_allowed" satisfies BroadcastHoldReason })
        .where(
          and(
            eq(broadcastRecipients.id, next?.id ?? ""),
            eq(broadcastRecipients.status, "pending"),
            runningBroadcast(broadcast.id),
          ),
        ),
      db
        .update(broadcasts)
        .set({ pausedAt: input.now, status: "paused", updatedAt: input.now })
        .where(
          and(eq(broadcasts.id, broadcast.id), eq(broadcasts.status, "running")),
        ),
    ]);
    return null;
  }

  const claimable = or(
    eq(broadcastRecipients.status, "pending"),
    and(
      eq(broadcastRecipients.status, "processing"),
      lte(broadcastRecipients.updatedAt, staleBefore),
    ),
  );

  for (let attempt = 0; attempt < CLAIM_ATTEMPTS; attempt += 1) {
    const [[pending], [stale]] =
      attempt === 0 ? candidates : await db.batch(candidateQueries);
    const recipient =
      stale && (!pending || stale.position < pending.position) ? stale : pending;

    if (!recipient) {
      // Complete only when nothing is pending or still leased.
      await db
        .update(broadcasts)
        .set({
          completedAt: input.now,
          status: "completed",
          updatedAt: input.now,
        })
        .where(
          and(
            eq(broadcasts.id, broadcast.id),
            eq(broadcasts.status, "running"),
            sql`not exists (select 1 from ${broadcastRecipients} where ${broadcastRecipients.broadcastId} = ${broadcast.id} and ${broadcastRecipients.status} in ('pending', 'processing'))`,
          ),
        );
      return null;
    }

    // Older workers did not atomically link queued messages. Recover their
    // already committed sends by the broadcast tag and frozen recipient.
    if (recipient.status === "processing" && !recipient.messageId) {
      const [existing] = await db
        .select({ id: messages.id })
        .from(messages)
        .where(
          and(
            eq(messages.orgId, broadcast.orgId),
            eq(messages.environment, broadcast.environment),
            sql`exists (select 1 from json_each(${messages.tags}) where json_extract(value, '$.name') = 'broadcast_id' and json_extract(value, '$.value') = ${broadcast.id})`,
            // A test email has the tag of its broadcast too.
            sql`not exists (select 1 from json_each(${messages.tags}) where json_extract(value, '$.name') = 'broadcast_test')`,
            sql`json(${messages.to}) = json_array(${recipient.email})`,
          ),
        )
        .orderBy(asc(messages.createdAt), asc(messages.id))
        .limit(1);
      recipient.messageId = existing?.id ?? null;
    }

    const [claimed, suppressions, optedOutContacts] = await db.batch([
      db
        .update(broadcastRecipients)
        .set({ messageId: recipient.messageId, status: "processing", updatedAt: input.now })
        .where(
          and(
            eq(broadcastRecipients.id, recipient.id),
            claimable,
            runningBroadcast(broadcast.id),
          ),
        )
        .returning({ id: broadcastRecipients.id }),
      db
        .select({ id: emailSuppressions.id })
        .from(emailSuppressions)
        .where(
          and(
            eq(emailSuppressions.orgId, broadcast.orgId),
            eq(emailSuppressions.email, recipient.email),
          ),
        )
        .limit(1),
      // The recipient list is a snapshot, so a contact may have opted out since: the
      // listed one, one for the address that its audience has got in its place, as when
      // somebody imports the list again, or the organisation-level one.
      db
        .select({ id: contacts.id })
        .from(contacts)
        .where(
          and(
            isNotNull(contacts.unsubscribedAt),
            // Two lookups by index. With "or", or with the plus left out, SQLite reads
            // every contact of the organisation for each recipient.
            sql`+${contacts.orgId} = ${broadcast.orgId}`,
            sql`${contacts.id} in (
              select id from ${contacts} where id = ${recipient.contactId}
              union all
              select id from ${contacts} where org_id = ${broadcast.orgId} and email = ${recipient.email}
                and (audience_id is null or audience_id = ${broadcast.sourceAudienceId}))`,
          ),
        )
        .limit(1),
    ]);

    if (claimed.length === 1) {
      return {
        broadcast,
        claimedAt: input.now,
        recipient,
        suppressed: suppressions.length > 0 || optedOutContacts.length > 0,
      };
    }
  }

  return null;
}

async function finishRecipient(input: {
  claimedAt: Date;
  broadcastId: string;
  failureCode?: string;
  messageId?: string;
  now: Date;
  recipientId: string;
  status: Exclude<BroadcastRecipientStatus, "pending" | "processing">;
}) {
  await db.batch([
    db
      .update(broadcastRecipients)
      .set({
        failureCode: input.failureCode ?? null,
        ...(input.messageId ? { messageId: input.messageId } : {}),
        processedAt: input.now,
        status: input.status,
        updatedAt: input.now,
      })
      .where(
        and(
          eq(broadcastRecipients.id, input.recipientId),
          eq(broadcastRecipients.status, "processing"),
          eq(broadcastRecipients.updatedAt, input.claimedAt),
        ),
      ),
    db
      .update(broadcasts)
      .set({ updatedAt: input.now })
      .where(eq(broadcasts.id, input.broadcastId)),
  ]);
}

/** When a rate limit allows the next recipient. */
function rateLimitEnds(now: Date, retryAfterSeconds: number): Date {
  const delaySeconds = Number.isFinite(retryAfterSeconds)
    ? Math.max(1, Math.ceil(retryAfterSeconds))
    : 60;
  return new Date(now.getTime() + delaySeconds * 1000);
}

/**
 * Give a leased recipient back and stop the run, because whatever refused this
 * recipient would refuse all the others: until `until`, or until a person
 * resumes the broadcast.
 */
async function stopRun(input: {
  claimedAt: Date;
  broadcastId: string;
  next:
    | { holdReason?: BroadcastHoldReason; until: Date }
    | { holdReason: BroadcastHoldReason };
  now: Date;
  recipientId: string;
}) {
  const { next } = input;
  // A pause or cancel may commit while queueEmail runs; never overwrite it.
  // The broadcast status is read inside each statement, not before the batch.
  const cancelled = sql`(select ${broadcasts.status} from ${broadcasts} where ${eq(broadcasts.id, input.broadcastId)}) = 'cancelled'`;
  const [, updated] = await db.batch([
    db
      .update(broadcastRecipients)
      .set({
        failureCode: next.holdReason ?? null,
        processedAt: sql`case when ${cancelled} then ${input.now.getTime()} else null end`,
        status: sql`case when ${cancelled} then 'cancelled' else 'pending' end`,
        updatedAt: input.now,
      })
      .where(
        and(
          eq(broadcastRecipients.id, input.recipientId),
          eq(broadcastRecipients.status, "processing"),
          eq(broadcastRecipients.updatedAt, input.claimedAt),
        ),
      ),
    // Change it only if this worker still owned the lease (now released to
    // pending) and the broadcast is still running.
    db
      .update(broadcasts)
      .set({
        ...("until" in next
          ? { pausedAt: null, scheduledFor: next.until, status: "scheduled" as const }
          : { pausedAt: input.now, status: "paused" as const }),
        updatedAt: input.now,
      })
      .where(
        and(
          eq(broadcasts.id, input.broadcastId),
          eq(broadcasts.status, "running"),
          sql`exists (select 1 from ${broadcastRecipients} where ${broadcastRecipients.id} = ${input.recipientId} and ${broadcastRecipients.status} = 'pending' and ${broadcastRecipients.updatedAt} = ${input.now.getTime()})`,
        ),
      )
      .returning({ id: broadcasts.id, orgId: broadcasts.orgId }),
  ]);
  const [stopped] = updated;
  if (stopped && "until" in next) {
    requestBroadcastJob({
      broadcastId: stopped.id,
      orgId: stopped.orgId,
      runAt: next.until,
    });
  }
}

export async function processBroadcast(
  input: { broadcastId: string; orgId: string },
  dependencies: ProcessBroadcastDependencies = {},
): Promise<void> {
  const now = dependencies.now ?? (() => new Date());
  const queue = dependencies.queue ?? queueEmail;
  const limit =
    typeof dependencies.maxRecipientsPerRun === "number" &&
    Number.isFinite(dependencies.maxRecipientsPerRun)
      ? Math.max(1, Math.trunc(dependencies.maxRecipientsPerRun))
      : DEFAULT_RECIPIENTS_PER_RUN;
  const startedAt = Date.now();

  for (let handled = 0; ; handled += 1) {
    if (handled >= limit || Date.now() - startedAt > RUN_TIME_BUDGET_MS) {
      // Bounded slice: continue in a fresh queue job (the per-minute reconcile
      // also re-dispatches running broadcasts if this hint is lost).
      const sliceEnd = now();
      await db
        .update(broadcasts)
        .set({ updatedAt: sliceEnd })
        .where(
          and(
            eq(broadcasts.id, input.broadcastId),
            eq(broadcasts.orgId, input.orgId),
            eq(broadcasts.status, "running"),
          ),
        );
      requestBroadcastJob({ ...input, runAt: sliceEnd });
      return;
    }
    const claimed = await claimRecipient({ ...input, now: now() });

    if (!claimed) {
      return;
    }

    const { broadcast, claimedAt, recipient, suppressed } = claimed;
    if (recipient.messageId) {
      await finishRecipient({
        broadcastId: broadcast.id,
        claimedAt,
        messageId: recipient.messageId,
        now: now(),
        recipientId: recipient.id,
        status: "queued",
      });
      continue;
    }
    if (suppressed) {
      await finishRecipient({
        broadcastId: broadcast.id,
        claimedAt,
        now: now(),
        recipientId: recipient.id,
        status: "suppressed",
      });
      continue;
    }

    try {
      const rendered = renderTemplateForSend(
        {
          html: broadcast.templateHtml,
          requiredVariables: broadcast.templateRequiredVariables,
          subject: broadcast.templateSubject,
          text: broadcast.templateText,
        },
        recipient.data,
      );
      const headers = oneClickUnsubscribeHeaders(recipient.data.unsubscribe_url);
      const message = await queue({
        allowAttachments: false,
        broadcastRecipient: {
          broadcastId: broadcast.id,
          recipientId: recipient.id,
          claimedAt,
        },
        payload: {
          from: broadcast.from,
          ...(headers ? { headers } : {}),
          ...(rendered.html === null ? {} : { html: rendered.html }),
          subject: rendered.subject,
          tags: [{ name: "broadcast_id", value: broadcast.id }],
          ...(rendered.text === null ? {} : { text: rendered.text }),
          to: [recipient.email],
        },
        principal: {
          actorUserId: broadcast.createdByUserId,
          apiKeyId: broadcast.apiKeyId,
          environment: broadcast.environment,
          orgId: broadcast.orgId,
          scopes: null,
        },
      });

      // A new message links and completes its recipient in the same batch. A
      // replay found an earlier message, so its recipient still needs closing.
      if (message.replayed) {
        await finishRecipient({
          broadcastId: broadcast.id,
          claimedAt,
          messageId: message.id,
          now: now(),
          recipientId: recipient.id,
          status: "queued",
        });
      }
    } catch (error) {
      // As when somebody who opted out is deleted this moment. The others still get it.
      if (error instanceof BroadcastLeaseLostError) continue;
      const unavailable =
        error instanceof OpenTrackingConfigurationError ||
        error instanceof OutboundProviderConfigurationError ||
        error instanceof RateLimitConfigurationError;
      if (unavailable) {
        console.error(`PaperBoy is holding broadcast ${broadcast.id}: ${error.name}.`);
      }
      if (unavailable || error instanceof RateLimitError || error instanceof DomainError) {
        const stoppedAt = now();
        await stopRun({
          broadcastId: broadcast.id,
          claimedAt,
          next:
            error instanceof RateLimitError
              ? { until: rateLimitEnds(stoppedAt, error.retryAfterSeconds) }
              : unavailable
                ? {
                    holdReason: "sending_unavailable",
                    until: new Date(stoppedAt.getTime() + UNAVAILABLE_RETRY_MS),
                  }
                : { holdReason: "domain_not_verified" },
          now: stoppedAt,
          recipientId: recipient.id,
        });
        return;
      }
      // Unexpected persistence/provider failures may occur after commit. Leave
      // the lease recoverable instead of reporting a terminal failed recipient.
      if (!(error instanceof TemplateError || error instanceof EmailError)) {
        throw error;
      }
      await finishRecipient({
        broadcastId: broadcast.id,
        claimedAt,
        failureCode: failureCode(error),
        now: now(),
        recipientId: recipient.id,
        status:
          error instanceof EmailError &&
          error.code === "RECIPIENT_SUPPRESSED"
            ? "suppressed"
            : "failed",
      });
    }
  }
}

type RecipientSnapshot = {
  contactId: string;
  data: Record<string, unknown>;
  email: string;
  position: number;
};

function recipientSnapshots(
  audience: AudienceRecipient[],
  orgId: string,
  unsubscribeUrl: UnsubscribeUrl = (contactId, email) =>
    createUnsubscribeUrl({ contactId, email, orgId }),
): RecipientSnapshot[] {
  return audience.map((contact) => ({
    contactId: contact.id,
    data: {
      contact: { email: contact.email, name: contact.name ?? "" },
      email: contact.email,
      name: contact.name ?? "",
      unsubscribe_url: unsubscribeUrl(contact.id, contact.email),
    },
    email: contact.email,
    position: contact.position,
  }));
}

/**
 * Insert recipients with one JSON parameter per chunk (D1 allows at most 100
 * bound parameters per statement). `onlyIf` guards every chunk, so a batch
 * whose leading guarded write lost its race inserts nothing.
 */
function recipientInsertStatements(
  broadcastId: string,
  recipients: RecipientSnapshot[],
  now: Date,
  onlyIf?: ReturnType<typeof sql>,
) {
  return jsonChunks(
    recipients.map((recipient) => ({
      c: recipient.contactId,
      d: recipient.data,
      e: recipient.email,
      i: crypto.randomUUID(),
      p: recipient.position,
    })),
  ).map((chunk) =>
    db.run(sql`
      insert into ${broadcastRecipients}
        (id, broadcast_id, contact_id, email, position, data, status, created_at, updated_at)
      select json_extract(value, '$.i'), ${broadcastId}, json_extract(value, '$.c'),
             json_extract(value, '$.e'), json_extract(value, '$.p'),
             json(json_extract(value, '$.d')), 'pending', ${now.getTime()}, ${now.getTime()}
      from json_each(${chunk})
      ${onlyIf ? sql`where ${onlyIf}` : sql``}
    `),
  );
}

/**
 * The one broadcast that an idempotency key can create. Deriving its ID from the
 * key means that a retry, even one racing the first request, finds it there.
 */
function idempotentBroadcastId(principal: BroadcastPrincipal, idempotencyKey: string): string {
  const { actorUserId, apiKeyId, orgId } = principal;
  const hash = createHash("sha256")
    .update(JSON.stringify(["broadcast", orgId, apiKeyId ?? actorUserId, idempotencyKey]))
    .digest();
  // RFC 9562 version 8: a UUID with content of our own.
  hash[6] = (hash[6]! & 0x0f) | 0x80;
  hash[8] = (hash[8]! & 0x3f) | 0x80;
  return hash
    .toString("hex", 0, 16)
    .replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, "$1-$2-$3-$4-$5");
}

/** What an earlier request with the same key created, or null if there is none. */
async function replayedBroadcast(input: {
  broadcastId: string;
  definition: ReturnType<typeof parseCreateBroadcastInput>;
  orgId: string;
}): Promise<BroadcastRecord | null> {
  const { broadcastId, definition, orgId } = input;
  const record = await readBroadcastRecord({ broadcastId, orgId }).catch((error: unknown) => {
    if (error instanceof BroadcastError && error.code === "BROADCAST_NOT_FOUND") return null;
    throw error;
  });
  if (!record) return null;
  // A deleted audience or template leaves null, which says nothing either way.
  const sameRecord = (stored: string | null, asked: string) =>
    stored === null || stored === asked.toLowerCase();
  // The schedule is not compared: it moves while the broadcast waits for a limit.
  if (
    record.name !== definition.name ||
    record.from !== definition.from ||
    !sameRecord(record.sourceAudienceId, definition.audienceId) ||
    !sameRecord(record.sourceTemplateId, definition.templateId)
  ) {
    throw new BroadcastError("IDEMPOTENCY_CONFLICT");
  }
  return record;
}

/**
 * A contact, audience, or template can be deleted between reading it and writing
 * a broadcast that refers to it. D1 then writes nothing, so begin again: this time
 * the contact is left out, or the caller hears that the audience does not exist.
 */
async function startingOverIfDeleted<T>(run: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await run();
    } catch (error) {
      const foreignKeyViolation = "23503";
      if (attempt === 3 || !isPostgresErrorCode(error, foreignKeyViolation)) throw error;
    }
  }
}

type CreateBroadcastRequest = {
  /** Already validated; a retry with the same key returns the first broadcast. */
  idempotencyKey?: string | null;
  payload: unknown;
  principal: BroadcastPrincipal;
  /** Refuse variables that would be blank for everybody, not only required ones. */
  refuseBlankVariables?: boolean;
};

export async function createBroadcast(
  input: CreateBroadcastRequest,
  dependencies: ProcessBroadcastDependencies = {},
): Promise<BroadcastRecord> {
  return startingOverIfDeleted(() => createBroadcastOnce(input, dependencies));
}

async function createBroadcastOnce(
  input: CreateBroadcastRequest,
  dependencies: ProcessBroadcastDependencies,
): Promise<BroadcastRecord> {
  const actorUserId = await requireOrganizationPermission({
    actorUserId: input.principal.actorUserId,
    orgId: input.principal.orgId,
    permission: "broadcasts.create",
  });
  const definition = parseCreateBroadcastInput(input.payload);
  const { orgId } = input.principal;
  const broadcastId = input.idempotencyKey
    ? idempotentBroadcastId(input.principal, input.idempotencyKey)
    : crypto.randomUUID();
  if (input.idempotencyKey) {
    const earlier = await replayedBroadcast({ broadcastId, definition, orgId });
    if (earlier) return earlier;
  }
  const now = dependencies.now?.() ?? new Date();
  if (definition.scheduledFor && definition.scheduledFor <= now) {
    throw new BroadcastError("VALIDATION_ERROR", [
      {
        field: "scheduled_for",
        message: "Schedule broadcasts in the future.",
      },
    ]);
  }
  const [template, audience] = await Promise.all([
    getTemplate({
      actorUserId,
      orgId: input.principal.orgId,
      templateId: definition.templateId,
    }),
    getActiveAudienceContacts({
      audienceId: definition.audienceId,
      orgId: input.principal.orgId,
    }),
  ]);
  requirePublishedTemplate(template);
  requireBroadcastVariables(template, { refuseBlank: input.refuseBlankVariables });
  if (audience.length === 0) throw new AudienceError("AUDIENCE_EMPTY");
  const templateBodies = withUnsubscribeFooter({
    html: template.html,
    text: template.text,
  });
  const recipients = recipientSnapshots(
    audience,
    input.principal.orgId,
    dependencies.unsubscribeUrl,
  );
  const actorCanCreate = hasBroadcastPermissionSql(
    { actorUserId, orgId: input.principal.orgId },
    BROADCAST_CREATE_ROLES,
  );
  const broadcastCreated = sql`exists (select 1 from ${broadcasts} where ${eq(broadcasts.id, broadcastId)} and ${broadcasts.orgId} = ${input.principal.orgId})`;
  const initialStatus: BroadcastStatus = definition.scheduledFor
    ? "scheduled"
    : "running";
  // Re-check actor permission, create the broadcast, and freeze its recipient
  // list in one atomic batch.
  const create = db.batch([
    broadcastMembershipQuery({ actorUserId, orgId: input.principal.orgId }),
    db
      .insert(broadcasts)
      .select(
        db
          .select({
            id: sql`${broadcastId}`.as("id"),
            orgId: sql`${input.principal.orgId}`.as("org_id"),
            apiKeyId: sql`${input.principal.apiKeyId}`.as("api_key_id"),
            createdByUserId: sql`${actorUserId}`.as("created_by_user_id"),
            sourceAudienceId: sql`${definition.audienceId}`.as("source_audience_id"),
            sourceTemplateId: sql`${template.id}`.as("source_template_id"),
            name: sql`${definition.name}`.as("name"),
            from: sql`${definition.from}`.as("from"),
            templateName: sql`${template.name}`.as("template_name"),
            templateRequiredVariables: sql`${JSON.stringify(template.requiredVariables)}`.as(
              "template_required_variables",
            ),
            templateSubject: sql`${template.subject}`.as("template_subject"),
            templateHtml: sql`${templateBodies.html}`.as("template_html"),
            templateText: sql`${templateBodies.text}`.as("template_text"),
            environment: sql`${input.principal.environment}`.as("environment"),
            status: sql`${initialStatus}`.as("status"),
            scheduledFor: sql`${definition.scheduledFor ? definition.scheduledFor.getTime() : null}`.as(
              "scheduled_for",
            ),
            pausedAt: sql`null`.as("paused_at"),
            completedAt: sql`null`.as("completed_at"),
            cancelledAt: sql`null`.as("cancelled_at"),
            createdAt: sql`${now.getTime()}`.as("created_at"),
            updatedAt: sql`${now.getTime()}`.as("updated_at"),
          })
          .from(sql`(select 1)`)
          .where(actorCanCreate),
      )
      .returning(),
    ...recipientInsertStatements(broadcastId, recipients, now, broadcastCreated),
  ]);
  let created: Awaited<typeof create>;
  try {
    created = await create;
  } catch (error) {
    // Another request with the same key was first, or this one did create it and
    // only the answer was lost. Whoever hears that it failed sends it again, to
    // everybody. The cron starts it if nothing else does.
    const existing = await replayedBroadcast({ broadcastId, definition, orgId }).catch(
      (reason: unknown) => {
        throw reason instanceof BroadcastError ? reason : error;
      },
    );
    if (!existing) throw error;
    return existing;
  }
  const [[writeMembership], [createdRow]] = created;
  assertOrganizationRole(writeMembership, "broadcasts.create");
  if (!createdRow) {
    throw new BroadcastError("BROADCAST_NOT_FOUND");
  }

  if (!definition.scheduledFor && dependencies.queue) {
    await processBroadcast(
      { broadcastId: createdRow.id, orgId: input.principal.orgId },
      dependencies,
    );
    return readBroadcastRecord({
      broadcastId: createdRow.id,
      orgId: input.principal.orgId,
    });
  }

  requestBroadcastJob({
    broadcastId: createdRow.id,
    orgId: input.principal.orgId,
    runAt: definition.scheduledFor ?? now,
  });

  return recordFromRow(createdRow, {
    ...emptyProgress(),
    pending: recipients.length,
    total: recipients.length,
  });
}

/**
 * True until a broadcast has mailed its first recipient. While it waits for a
 * rate limit it is "scheduled" again, but some people already have it.
 */
const nobodyReached = (broadcastId: string) =>
  sql`not exists (select 1 from ${broadcastRecipients} where ${eq(broadcastRecipients.broadcastId, broadcastId)} and ${inArray(
    broadcastRecipients.status,
    BROADCAST_RECIPIENT_STATUSES.filter((status) => !UNREACHED_RECIPIENT_STATUSES.includes(status)),
  )})`;

type UpdateBroadcastRequest = {
  actorUserId: string | null;
  broadcastId: string;
  /** When what is being changed was last changed; refuse if it has been since. */
  expectedUpdatedAt?: number;
  orgId: string;
  payload: unknown;
  /** As when creating one. */
  refuseBlankVariables?: boolean;
};

export async function updateScheduledBroadcast(
  input: UpdateBroadcastRequest,
  dependencies: Pick<ProcessBroadcastDependencies, "now" | "unsubscribeUrl"> = {},
): Promise<BroadcastRecord> {
  return startingOverIfDeleted(() => updateScheduledBroadcastOnce(input, dependencies));
}

async function updateScheduledBroadcastOnce(
  input: UpdateBroadcastRequest,
  dependencies: Pick<ProcessBroadcastDependencies, "now" | "unsubscribeUrl">,
): Promise<BroadcastRecord> {
  const actorUserId = await requireOrganizationPermission({
    ...input,
    permission: "broadcasts.control",
  });
  requireBroadcastId(input.broadcastId);
  const refuseIfChanged = ({ updatedAt }: { updatedAt: Date }) => {
    if (input.expectedUpdatedAt && updatedAt.getTime() !== input.expectedUpdatedAt) {
      throw new BroadcastError("VALIDATION_ERROR", [
        { field: "version", message: "Somebody else has changed this broadcast." },
      ]);
    }
  };
  const [initial] = await db
    .select()
    .from(broadcasts)
    .where(
      and(
        eq(broadcasts.id, input.broadcastId),
        eq(broadcasts.orgId, input.orgId),
      ),
    )
    .limit(1);
  // Before anything else is refused: the form comes back with the version that is
  // there now, so nothing would say later that somebody had changed it.
  if (initial) refuseIfChanged(initial);

  const definition = parseUpdateBroadcastInput(input.payload);
  const now = dependencies.now?.() ?? new Date();
  if (definition.scheduledFor && definition.scheduledFor <= now) {
    throw new BroadcastError("VALIDATION_ERROR", [
      {
        field: "scheduled_for",
        message: "Schedule broadcasts in the future.",
      },
    ]);
  }

  if (!initial) {
    throw new BroadcastError("BROADCAST_NOT_FOUND");
  }
  if (initial.status !== "scheduled" || !initial.scheduledFor) {
    throw new BroadcastError("INVALID_TRANSITION");
  }

  const [template, audience] = await Promise.all([
    definition.templateId
      ? getTemplate({
          actorUserId,
          orgId: input.orgId,
          templateId: definition.templateId,
        })
      : null,
    definition.audienceId
      ? getActiveAudienceContacts({
          audienceId: definition.audienceId,
          orgId: input.orgId,
        })
      : null,
  ]);
  if (audience && audience.length === 0) throw new AudienceError("AUDIENCE_EMPTY");
  if (template) {
    requirePublishedTemplate(template);
    requireBroadcastVariables(template);
  }

  const recipients =
    audience && recipientSnapshots(audience, input.orgId, dependencies.unsubscribeUrl);
  const templateBodies = template
    ? withUnsubscribeFooter({ html: template.html, text: template.text })
    : null;
  const actorCanControl = hasBroadcastPermissionSql(
    { actorUserId, orgId: input.orgId },
    BROADCAST_CONTROL_ROLES,
  );

  // Optimistic concurrency replaces the row lock: a concurrent edit makes the
  // guarded update miss, and this edit re-applies on the fresh row.
  const applyEdit = async (
    current: typeof initial,
  ): Promise<{
    progress: BroadcastProgress;
    row: typeof broadcasts.$inferSelect;
    runAt: Date;
  } | null> => {
    refuseIfChanged(current);
    const before = templateBodies ?? { html: current.templateHtml, text: current.templateText };
    const nextTemplateHtml =
      definition.html !== undefined
        ? withUnsubscribeFooter({ html: definition.html, text: before.text }).html
        : before.html;
    // The text goes with the HTML it was written for. If that has changed, it would
    // tell some readers what was just corrected, so delivery makes one from the HTML.
    const nextTemplateText =
      nextTemplateHtml !== null && !sameLines(nextTemplateHtml, before.html) ? null : before.text;

    const next = {
      html: nextTemplateHtml,
      requiredVariables: template?.requiredVariables ?? current.templateRequiredVariables,
      subject: definition.subject ?? template?.subject ?? current.templateSubject,
      text: nextTemplateText,
    };
    requireBroadcastVariables(next, { refuseBlank: input.refuseBlankVariables });

    // A variable that has been edited out is no longer required. It would fail for
    // every recipient, since one that nothing refers to counts as missing.
    const variables = templateVariablePaths(next);
    const requiredVariables = next.requiredVariables.filter((path) => variables.includes(path));

    if (nextTemplateHtml === null && nextTemplateText === null) {
      throw new BroadcastError("VALIDATION_ERROR", [
        {
          field: "html",
          message: "A broadcast requires an HTML or plain-text body.",
        },
      ]);
    }
    if (contentBytes(nextTemplateHtml, nextTemplateText) > MAX_ROW_CONTENT_BYTES) {
      throw new BroadcastError("VALIDATION_ERROR", [
        { field: "html", message: "The HTML and text must not exceed 1.95 MB together." },
      ]);
    }

    // Optimistic guard in place of the row lock: advance updatedAt strictly
    // past current.updatedAt so same-millisecond edits never collide on the
    // recipient-rewrite guard, and condition the rewrite on that edit committing.
    const editTime = new Date(
      Math.max(now.getTime(), current.updatedAt.getTime() + 1),
    );
    const applied = sql`exists (select 1 from ${broadcasts} where ${eq(broadcasts.id, input.broadcastId)} and ${broadcasts.orgId} = ${input.orgId} and ${broadcasts.status} = 'scheduled' and ${broadcasts.updatedAt} = ${editTime.getTime()})`;
    const batchResults = await db.batch([
      broadcastMembershipQuery({ actorUserId, orgId: input.orgId }),
      db
        .update(broadcasts)
        .set({
          ...(definition.audienceId
            ? { sourceAudienceId: definition.audienceId }
            : {}),
          ...(definition.from ? { from: definition.from } : {}),
          ...(definition.name ? { name: definition.name } : {}),
          ...(definition.scheduledFor
            ? { scheduledFor: definition.scheduledFor }
            : {}),
          ...(template && templateBodies
            ? {
                sourceTemplateId: template.id,
                templateHtml: templateBodies.html,
                templateName: template.name,
                templateSubject: template.subject,
                templateText: templateBodies.text,
              }
            : {}),
          templateRequiredVariables: requiredVariables,
          ...(definition.subject ? { templateSubject: definition.subject } : {}),
          ...(definition.html !== undefined
            ? { templateHtml: nextTemplateHtml, templateText: nextTemplateText }
            : {}),
          updatedAt: editTime,
        })
        .where(
          and(
            eq(broadcasts.id, input.broadcastId),
            eq(broadcasts.orgId, input.orgId),
            eq(broadcasts.status, "scheduled"),
            eq(broadcasts.updatedAt, current.updatedAt),
            nobodyReached(input.broadcastId),
            actorCanControl,
          ),
        )
        .returning(),
      ...(recipients
        ? [
            db
              .delete(broadcastRecipients)
              .where(
                and(
                  eq(broadcastRecipients.broadcastId, input.broadcastId),
                  applied,
                ),
              ),
            ...recipientInsertStatements(input.broadcastId, recipients, editTime, applied),
          ]
        : []),
      broadcastProgressRowsQuery(input.broadcastId),
    ]);
    const [writeMembership] = batchResults[0] as Array<{ role: string }>;
    assertOrganizationRole(writeMembership, "broadcasts.control");
    const [updated] = batchResults[1] as Array<typeof broadcasts.$inferSelect>;
    if (!updated) return null;
    const progressRows = batchResults[batchResults.length - 1] as Array<{
      count: number;
      status: BroadcastRecipientStatus;
    }>;
    return {
      progress: progressFromRows(progressRows),
      row: updated,
      runAt: updated.scheduledFor ?? current.scheduledFor!,
    };
  };

  let edited = await applyEdit(initial);
  for (let attempt = 1; attempt < CLAIM_ATTEMPTS && !edited; attempt += 1) {
    const [[retryMembership], [current]] = await db.batch([
      broadcastMembershipQuery({ actorUserId, orgId: input.orgId }),
      db
        .select()
        .from(broadcasts)
        .where(
          and(
            eq(broadcasts.id, input.broadcastId),
            eq(broadcasts.orgId, input.orgId),
          ),
        )
        .limit(1),
    ]);
    assertOrganizationRole(retryMembership, "broadcasts.control");
    if (!current) {
      throw new BroadcastError("BROADCAST_NOT_FOUND");
    }
    if (current.status !== "scheduled" || !current.scheduledFor) {
      throw new BroadcastError("INVALID_TRANSITION");
    }
    edited = await applyEdit(current);
  }
  if (!edited) throw new BroadcastError("INVALID_TRANSITION");

  requestBroadcastJob({
    broadcastId: input.broadcastId,
    orgId: input.orgId,
    runAt: edited.runAt,
  });

  return recordFromRow(edited.row, edited.progress);
}

export async function processBroadcastJob(
  input: { broadcastId: string; orgId: string },
  dependencies: ProcessBroadcastDependencies = {},
): Promise<boolean> {
  requireBroadcastId(input.broadcastId);
  const now = dependencies.now?.() ?? new Date();
  // Atomically start a due scheduled broadcast and read current state in one
  // D1 batch so already-running and newly-due broadcasts both take 1 round trip.
  const [[started], [broadcast]] = await db.batch([
    db
      .update(broadcasts)
      .set({ status: "running", updatedAt: now })
      .where(
        and(
          eq(broadcasts.id, input.broadcastId),
          eq(broadcasts.orgId, input.orgId),
          eq(broadcasts.status, "scheduled"),
          lte(broadcasts.scheduledFor, now),
        ),
      )
      .returning({ id: broadcasts.id, orgId: broadcasts.orgId }),
    db
      .select({
        id: broadcasts.id,
        orgId: broadcasts.orgId,
        status: broadcasts.status,
      })
      .from(broadcasts)
      .where(
        and(
          eq(broadcasts.id, input.broadcastId),
          eq(broadcasts.orgId, input.orgId),
        ),
      )
      .limit(1),
  ]);

  const runnable =
    started ??
    (broadcast?.status === "running"
      ? { id: broadcast.id, orgId: broadcast.orgId }
      : null);

  if (!runnable) return false;
  await processBroadcast(
    { broadcastId: runnable.id, orgId: runnable.orgId },
    dependencies,
  );
  return true;
}

export async function processNextScheduledBroadcast(
  dependencies: ProcessBroadcastDependencies = {},
): Promise<boolean> {
  const now = dependencies.now?.() ?? new Date();
  // Claim the earliest due scheduled broadcast in one conditional UPDATE,
  // matching the worker stores (no SELECT+UPDATE race loop).
  const duePredicate = and(
    eq(broadcasts.status, "scheduled"),
    lte(broadcasts.scheduledFor, now),
  );
  const candidate = db
    .select({ id: broadcasts.id })
    .from(broadcasts)
    .where(duePredicate)
    .orderBy(asc(broadcasts.scheduledFor), asc(broadcasts.createdAt), asc(broadcasts.id))
    .limit(1);
  const [claimed] = await db
    .update(broadcasts)
    .set({ status: "running", updatedAt: now })
    .where(and(inArray(broadcasts.id, candidate), duePredicate))
    .returning({ id: broadcasts.id, orgId: broadcasts.orgId });

  if (!claimed) return false;
  await processBroadcast(
    { broadcastId: claimed.id, orgId: claimed.orgId },
    dependencies,
  );
  return true;
}

export async function listBroadcasts(input: {
  actorUserId: string | null;
  orgId: string;
}): Promise<BroadcastSummary[]> {
  if (!input.actorUserId) {
    throw new BroadcastError("MEMBERSHIP_REQUIRED");
  }
  const {
    templateHtml: _html,
    templateText: _text,
    ...summaryColumns
  } = getTableColumns(broadcasts);
  const [[membership], rows, progressRows] = await db.batch([
    broadcastMembershipQuery({
      actorUserId: input.actorUserId,
      orgId: input.orgId,
    }),
    db
      .select({ ...summaryColumns, holdReason: holdReasonColumn() })
      .from(broadcasts)
      .where(eq(broadcasts.orgId, input.orgId))
      .orderBy(desc(broadcasts.createdAt), desc(broadcasts.id)),
    db
      .select({
        broadcastId: broadcastRecipients.broadcastId,
        count: count(),
        status: broadcastRecipients.status,
      })
      .from(broadcastRecipients)
      .innerJoin(broadcasts, eq(broadcasts.id, broadcastRecipients.broadcastId))
      .where(eq(broadcasts.orgId, input.orgId))
      .groupBy(broadcastRecipients.broadcastId, broadcastRecipients.status),
  ]);
  assertOrganizationRole(membership, "broadcasts.read");

  const progressById = new Map<string, BroadcastProgress>();
  for (const entry of progressRows) {
    const progress = progressById.get(entry.broadcastId) ?? emptyProgress();
    progress[entry.status] = entry.count;
    progress.total += entry.count;
    progressById.set(entry.broadcastId, progress);
  }
  return rows.map((row) =>
    summaryFromRow(row, progressById.get(row.id) ?? emptyProgress()),
  );
}

export async function getBroadcast(input: {
  actorUserId: string | null;
  broadcastId: string;
  orgId: string;
}): Promise<BroadcastRecord> {
  if (!input.actorUserId) {
    throw new BroadcastError("MEMBERSHIP_REQUIRED");
  }
  if (!BROADCAST_ID_PATTERN.test(input.broadcastId)) {
    await requireOrganizationPermission({ ...input, permission: "broadcasts.read" });
    throw new BroadcastError("BROADCAST_NOT_FOUND");
  }
  const [[membership], [row], progressRows] = await db.batch([
    broadcastMembershipQuery({
      actorUserId: input.actorUserId,
      orgId: input.orgId,
    }),
    db
      .select({ ...getTableColumns(broadcasts), holdReason: holdReasonColumn() })
      .from(broadcasts)
      .where(
        and(
          eq(broadcasts.id, input.broadcastId),
          eq(broadcasts.orgId, input.orgId),
        ),
      )
      .limit(1),
    db
      .select({
        count: count(),
        status: broadcastRecipients.status,
      })
      .from(broadcastRecipients)
      .where(eq(broadcastRecipients.broadcastId, input.broadcastId))
      .groupBy(broadcastRecipients.status),
  ]);
  assertOrganizationRole(membership, "broadcasts.read");
  if (!row) {
    throw new BroadcastError("BROADCAST_NOT_FOUND");
  }
  const progress = emptyProgress();
  for (const entry of progressRows) {
    progress[entry.status] = entry.count;
    progress.total += entry.count;
  }
  return recordFromRow(row, progress);
}

/**
 * How many emails of each broadcast are queued but not sent yet. That is usually
 * none, but a provider's daily limit can hold thousands back until the next day,
 * when the broadcast itself has long been completed. Starts from what is queued,
 * which is a short list, and not from the recipients, which can be a long one.
 */
export async function countWaitingBroadcastEmails(input: {
  broadcastId?: string;
  orgId: string;
}): Promise<Map<string, number>> {
  const rows = await db.all<{ broadcastId: string; waiting: number }>(sql`
    select recipient.broadcast_id as "broadcastId", count(*) as waiting
    from ${messages} as message
    cross join ${broadcastRecipients} as recipient on recipient.message_id = message.id
    where message.org_id = ${input.orgId} and message.status = 'queued'
      ${input.broadcastId ? sql`and recipient.broadcast_id = ${input.broadcastId}` : sql``}
    group by recipient.broadcast_id
  `);
  return new Map(rows.map(({ broadcastId, waiting }) => [broadcastId, waiting]));
}

export type AudienceChanges = { joined: number; removed: number };

/**
 * How the audience of each planned broadcast differs from the people it was planned
 * for: who has joined and will not get it, and who has been removed and still will.
 * Opting out is no difference, as it is respected whenever the broadcast goes out.
 */
export async function plannedAudienceChanges(input: {
  orgId: string;
}): Promise<Map<string, AudienceChanges>> {
  const blocked = (email: SQL) => sql`(
    exists (select 1 from ${emailSuppressions} where org_id = ${input.orgId} and email = ${email})
    or exists (select 1 from ${contacts} where org_id = ${input.orgId} and email = ${email}
      and audience_id is null and unsubscribed_at is not null)
  )`;
  const rows = await db.all<AudienceChanges & { broadcastId: string }>(sql`
    select planned.id as "broadcastId",
      (select count(*) from ${contacts} as contact
        where contact.audience_id = planned.source_audience_id
          and contact.created_at > (
            select created_at from ${broadcastRecipients} where broadcast_id = planned.id limit 1
          )
          and contact.unsubscribed_at is null
          and not ${blocked(sql`contact.email`)}
          and not exists (select 1 from ${broadcastRecipients} as recipient
            where recipient.broadcast_id = planned.id and recipient.email = contact.email)
      ) as joined,
      (select count(*) from ${broadcastRecipients} as recipient
        where recipient.broadcast_id = planned.id
          and recipient.status = 'pending' and recipient.contact_id is null
          and not ${blocked(sql`recipient.email`)}
          and not exists (select 1 from ${contacts} as contact
            where contact.audience_id = planned.source_audience_id and contact.email = recipient.email)
      ) as removed
    from ${broadcasts} as planned
    where planned.org_id = ${input.orgId} and planned.status = 'scheduled'
      and planned.source_audience_id is not null
  `);
  return new Map(
    rows
      .filter(({ joined, removed }) => joined + removed > 0)
      .map(({ broadcastId, joined, removed }) => [broadcastId, { joined, removed }]),
  );
}

async function setBroadcastStatus(input: {
  actorUserId: string | null;
  broadcastId: string;
  orgId: string;
  target: "paused" | "running" | "cancelled";
  now?: () => Date;
}): Promise<{ progress: BroadcastProgress; row: typeof broadcasts.$inferSelect }> {
  if (!input.actorUserId) {
    throw new BroadcastError("MEMBERSHIP_REQUIRED");
  }
  if (!BROADCAST_ID_PATTERN.test(input.broadcastId)) {
    await requireOrganizationPermission({
      actorUserId: input.actorUserId,
      orgId: input.orgId,
      permission: "broadcasts.control",
    });
    throw new BroadcastError("BROADCAST_NOT_FOUND");
  }
  const actorUserId = input.actorUserId;
  const now = input.now?.() ?? new Date();
  const actorCanControl = hasBroadcastPermissionSql(
    { actorUserId, orgId: input.orgId },
    BROADCAST_CONTROL_ROLES,
  );
  let updatedRow: typeof broadcasts.$inferSelect | null = null;
  let updatedProgress: BroadcastProgress | null = null;

  for (let attempt = 0; ; attempt += 1) {
    const [[membership], [current], currentProgressRows] = await db.batch([
      broadcastMembershipQuery({ actorUserId, orgId: input.orgId }),
      db
        .select()
        .from(broadcasts)
        .where(
          and(
            eq(broadcasts.id, input.broadcastId),
            eq(broadcasts.orgId, input.orgId),
          ),
        )
        .limit(1),
      broadcastProgressRowsQuery(input.broadcastId),
    ]);
    assertOrganizationRole(membership, "broadcasts.control");

    if (!current) {
      throw new BroadcastError("BROADCAST_NOT_FOUND");
    }

    if (current.status === input.target) {
      return { progress: progressFromRows(currentProgressRows), row: current };
    }

    if (input.target === "running" && current.status === "completed") {
      return { progress: progressFromRows(currentProgressRows), row: current };
    }

    // One that has begun is "scheduled" while it waits for the send limit, which
    // is most of the time for a long list, and must still stop when asked.
    const begun = currentProgressRows.some(
      ({ status }) => !UNREACHED_RECIPIENT_STATUSES.includes(status),
    );
    const allowed =
      (input.target === "paused" &&
        (current.status === "running" || (current.status === "scheduled" && begun))) ||
      (input.target === "running" && current.status === "paused") ||
      (input.target === "cancelled" &&
        (current.status === "scheduled" ||
          current.status === "running" ||
          current.status === "paused" ||
          // Everything is queued, but not everything has gone.
          (current.status === "completed" &&
            (await countWaitingBroadcastEmails(input)).size > 0)));

    if (!allowed) {
      throw new BroadcastError("INVALID_TRANSITION");
    }

    // Guarded on both actor permission and the status the transition was
    // validated against; recipient cancellation and progress readback commit
    // in the same atomic batch.
    const batchResults = await db.batch([
      broadcastMembershipQuery({ actorUserId, orgId: input.orgId }),
      db
        .update(broadcasts)
        .set({
          cancelledAt: input.target === "cancelled" ? now : null,
          pausedAt: input.target === "paused" ? now : null,
          status: input.target,
          updatedAt: now,
        })
        .where(
          and(
            eq(broadcasts.id, input.broadcastId),
            eq(broadcasts.orgId, input.orgId),
            eq(broadcasts.status, current.status),
            actorCanControl,
          ),
        )
        .returning(),
      ...(input.target === "cancelled"
        ? [
            db
              .update(broadcastRecipients)
              .set({ processedAt: now, status: "cancelled", updatedAt: now })
              .where(
                and(
                  eq(broadcastRecipients.broadcastId, input.broadcastId),
                  eq(broadcastRecipients.status, "pending"),
                  actorCanControl,
                  sql`exists (select 1 from ${broadcasts} where ${eq(broadcasts.id, input.broadcastId)} and ${broadcasts.orgId} = ${input.orgId} and ${broadcasts.status} = 'cancelled')`,
                ),
              ),
          ]
        : []),
      broadcastProgressRowsQuery(input.broadcastId),
    ]);
    const [writeMembership] = batchResults[0] as Array<{ role: string }>;
    assertOrganizationRole(writeMembership, "broadcasts.control");
    const changed = batchResults[1] as Array<typeof broadcasts.$inferSelect>;
    if (changed.length === 1) {
      const progressRows = batchResults[batchResults.length - 1] as Array<{
        count: number;
        status: BroadcastRecipientStatus;
      }>;
      updatedRow = changed[0];
      updatedProgress = progressFromRows(progressRows);
      break;
    }
    if (attempt >= CLAIM_ATTEMPTS) throw new BroadcastError("INVALID_TRANSITION");
  }

  if (input.target === "running") {
    requestBroadcastJob({
      broadcastId: input.broadcastId,
      orgId: input.orgId,
      runAt: now,
    });
  }

  return { progress: updatedProgress!, row: updatedRow };
}

const unfinished = (orgId: string) =>
  and(
    eq(broadcasts.orgId, orgId),
    inArray(broadcasts.status, ["scheduled", "running", "paused"]),
  );

/**
 * Unfinished broadcasts whose key or member may no longer send them. They are held
 * when they are due, which can be months after a key was replaced.
 */
export async function broadcastsWithoutSender(input: {
  now?: Date;
  orgId: string;
}): Promise<Set<string>> {
  const now = input.now ?? new Date();
  const senders = await broadcastSenders(unfinished(input.orgId));
  return new Set(
    senders
      .filter(
        (sender) =>
          !senderMaySend(
            { apiKeyId: sender.apiKeyId, environment: sender.broadcastEnvironment },
            sender,
            whenDue(sender.scheduledFor, now),
          ),
      )
      .map(({ broadcastId }) => broadcastId),
  );
}

/** How many unfinished broadcasts each API key still has to send. */
export async function unfinishedBroadcastsByKey(input: {
  orgId: string;
}): Promise<Map<string, number>> {
  const rows = await db
    .select({ apiKeyId: broadcasts.apiKeyId, broadcasts: count() })
    .from(broadcasts)
    .where(and(unfinished(input.orgId), isNotNull(broadcasts.apiKeyId)))
    .groupBy(broadcasts.apiKeyId);
  return new Map(rows.map((row) => [row.apiKeyId!, row.broadcasts]));
}

/**
 * Let a member send, under their own account, what a revoked key or somebody who has left
 * had planned. A paused one goes on from where it stopped, so nobody gets it twice.
 * Only for the console: a person has to decide it, or revoking a stolen key would not
 * stop what was planned with it.
 */
export async function takeOverBroadcast(
  input: { actorUserId: string; broadcastId: string; orgId: string },
  dependencies: Pick<ProcessBroadcastDependencies, "now"> = {},
): Promise<void> {
  await requireOrganizationPermission({ ...input, permission: "broadcasts.create" });
  requireBroadcastId(input.broadcastId);
  const now = dependencies.now?.() ?? new Date();
  const [sender] = await broadcastSenderQuery(input);
  if (!sender) throw new BroadcastError("BROADCAST_NOT_FOUND");
  const broadcast = { apiKeyId: sender.apiKeyId, environment: sender.broadcastEnvironment };
  if (senderMaySend(broadcast, sender, whenDue(sender.scheduledFor, now))) {
    throw new BroadcastError("INVALID_TRANSITION");
  }
  const [taken] = await db
    .update(broadcasts)
    .set({ apiKeyId: null, createdByUserId: input.actorUserId, updatedAt: now })
    .where(
      and(
        eq(broadcasts.id, input.broadcastId),
        eq(broadcasts.orgId, input.orgId),
        inArray(broadcasts.status, ["scheduled", "paused"]),
        // Still the sender that was looked at above.
        sender.apiKeyId ? eq(broadcasts.apiKeyId, sender.apiKeyId) : isNull(broadcasts.apiKeyId),
        hasBroadcastPermissionSql(input, BROADCAST_CREATE_ROLES),
      ),
    )
    .returning({ status: broadcasts.status });
  if (!taken) throw new BroadcastError("INVALID_TRANSITION");
  if (taken.status === "paused") await resumeBroadcast(input);
}

export async function pauseBroadcast(input: {
  actorUserId: string | null;
  broadcastId: string;
  orgId: string;
}): Promise<BroadcastRecord> {
  const updated = await setBroadcastStatus({ ...input, target: "paused" });
  return recordFromRow(updated.row, updated.progress);
}

export async function resumeBroadcast(
  input: {
    actorUserId: string | null;
    broadcastId: string;
    orgId: string;
  },
  dependencies: ProcessBroadcastDependencies = {},
): Promise<BroadcastRecord> {
  const updated = await setBroadcastStatus({
    ...input,
    target: "running",
    now: dependencies.now,
  });
  if (dependencies.queue) {
    await processBroadcast(input, dependencies);
    return readBroadcastRecord(input);
  }
  return recordFromRow(updated.row, updated.progress);
}

export async function cancelBroadcast(input: {
  actorUserId: string | null;
  broadcastId: string;
  orgId: string;
}): Promise<BroadcastRecord> {
  const updated = await setBroadcastStatus({ ...input, target: "cancelled" });
  return recordFromRow(updated.row, updated.progress);
}

// Running or paused broadcasts must be cancelled first so no recipient job is
// orphaned mid-send; delivered messages stay in logs after deletion.
const DELETABLE_BROADCAST_STATUSES: ReadonlySet<BroadcastStatus> = new Set<BroadcastStatus>([
  "scheduled",
  "completed",
  "cancelled",
]);

export async function deleteBroadcast(input: {
  actorUserId: string | null;
  broadcastId: string;
  orgId: string;
}): Promise<void> {
  if (!input.actorUserId) {
    throw new BroadcastError("MEMBERSHIP_REQUIRED");
  }
  if (!BROADCAST_ID_PATTERN.test(input.broadcastId)) {
    await requireOrganizationPermission({
      actorUserId: input.actorUserId,
      orgId: input.orgId,
      permission: "broadcasts.delete",
    });
    throw new BroadcastError("BROADCAST_NOT_FOUND");
  }

  const deletable = and(
    eq(broadcasts.id, input.broadcastId),
    eq(broadcasts.orgId, input.orgId),
    inArray(broadcasts.status, [...DELETABLE_BROADCAST_STATUSES]),
    hasBroadcastPermissionSql(
      { actorUserId: input.actorUserId, orgId: input.orgId },
      BROADCAST_DELETE_ROLES,
    ),
  );
  const now = new Date();
  const [[membership], , , deleted, [remaining]] = await db.batch([
    broadcastMembershipQuery({
      actorUserId: input.actorUserId,
      orgId: input.orgId,
    }),
    // Stop what has not gone yet. Once the broadcast is gone, nothing says any more
    // that these emails belong to it.
    db
      .update(messages)
      .set({ cancelledAt: now, status: "cancelled", updatedAt: now })
      .where(
        and(
          eq(messages.orgId, input.orgId),
          eq(messages.status, "queued"),
          inArray(
            messages.id,
            db
              .select({ id: broadcastRecipients.messageId })
              .from(broadcastRecipients)
              .innerJoin(broadcasts, eq(broadcasts.id, broadcastRecipients.broadcastId))
              .where(deletable),
          ),
        ),
      ),
    // One that is with the provider this moment may be put off, and must not go then.
    db
      .update(messages)
      .set({ lastErrorCode: BROADCAST_DELETED })
      .where(
        and(
          eq(messages.orgId, input.orgId),
          eq(messages.status, "sending"),
          inArray(
            messages.id,
            db
              .select({ id: broadcastRecipients.messageId })
              .from(broadcastRecipients)
              .innerJoin(broadcasts, eq(broadcasts.id, broadcastRecipients.broadcastId))
              .where(deletable),
          ),
        ),
      ),
    db.delete(broadcasts).where(deletable).returning({ id: broadcasts.id }),
    db
      .select({ id: broadcasts.id })
      .from(broadcasts)
      .where(
        and(
          eq(broadcasts.id, input.broadcastId),
          eq(broadcasts.orgId, input.orgId),
        ),
      )
      .limit(1),
  ]);
  assertOrganizationRole(membership, "broadcasts.delete");

  if (deleted.length === 0) {
    if (!remaining) {
      throw new BroadcastError("BROADCAST_NOT_FOUND");
    }
    throw new BroadcastError("INVALID_TRANSITION");
  }
}

export async function sendBroadcast(
  input: {
    actorUserId: string | null;
    broadcastId: string;
    orgId: string;
    payload: unknown;
  },
  dependencies: Pick<ProcessBroadcastDependencies, "now"> = {},
): Promise<BroadcastRecord> {
  if (!input.actorUserId) {
    throw new BroadcastError("MEMBERSHIP_REQUIRED");
  }

  let scheduledAt: Date | null = null;
  let validationError: BroadcastError | null = null;

  if (
    input.payload !== undefined &&
    input.payload !== null &&
    (!isPlainRecord(input.payload) ||
      Object.keys(input.payload).some((field) => field !== "scheduled_at"))
  ) {
    validationError = new BroadcastError("VALIDATION_ERROR", [
      { field: "body", message: "Only scheduled_at is supported." },
    ]);
  }

  const raw =
    !validationError && isPlainRecord(input.payload)
      ? input.payload["scheduled_at"]
      : undefined;

  if (!validationError && raw !== undefined && raw !== null) {
    scheduledAt = parseStrictRfc3339(raw);

    if (!scheduledAt) {
      validationError = new BroadcastError("VALIDATION_ERROR", [
        {
          field: "scheduled_at",
          message: "Use an RFC 3339 timestamp with an explicit UTC offset.",
        },
      ]);
    }
  }

  const now = dependencies.now?.() ?? new Date();

  if (!validationError && scheduledAt && scheduledAt <= now) {
    validationError = new BroadcastError("VALIDATION_ERROR", [
      { field: "scheduled_at", message: "Schedule broadcasts in the future." },
    ]);
  }

  if (validationError || !BROADCAST_ID_PATTERN.test(input.broadcastId)) {
    await requireOrganizationPermission({
      actorUserId: input.actorUserId,
      orgId: input.orgId,
      permission: "broadcasts.control",
    });
    if (!BROADCAST_ID_PATTERN.test(input.broadcastId)) {
      throw new BroadcastError("BROADCAST_NOT_FOUND");
    }
    throw validationError!;
  }

  const [[membership], started, [existing], progressRows] = await db.batch([
    broadcastMembershipQuery({
      actorUserId: input.actorUserId,
      orgId: input.orgId,
    }),
    db
      .update(broadcasts)
      .set({
        pausedAt: null,
        scheduledFor: scheduledAt,
        status: scheduledAt ? "scheduled" : "running",
        updatedAt: now,
      })
      .where(
        and(
          eq(broadcasts.id, input.broadcastId),
          eq(broadcasts.orgId, input.orgId),
          inArray(broadcasts.status, ["scheduled", "paused"]),
          hasBroadcastPermissionSql(
            { actorUserId: input.actorUserId, orgId: input.orgId },
            BROADCAST_CONTROL_ROLES,
          ),
        ),
      )
      .returning(),
    db
      .select({ id: broadcasts.id })
      .from(broadcasts)
      .where(
        and(
          eq(broadcasts.id, input.broadcastId),
          eq(broadcasts.orgId, input.orgId),
        ),
      )
      .limit(1),
    broadcastProgressRowsQuery(input.broadcastId),
  ]);
  assertOrganizationRole(membership, "broadcasts.control");

  if (started.length === 0) {
    if (!existing) {
      throw new BroadcastError("BROADCAST_NOT_FOUND");
    }
    throw new BroadcastError("INVALID_TRANSITION");
  }

  requestBroadcastJob({
    broadcastId: input.broadcastId,
    orgId: input.orgId,
    runAt: scheduledAt ?? now,
  });

  return recordFromRow(started[0], progressFromRows(progressRows));
}

export const BROADCAST_RECIPIENT_EVENT_TYPES = [
  "sent",
  "delivered",
  "opened",
  "clicked",
  "bounced",
  "complained",
  "unsubscribed",
  "suppressed",
] as const;

export type BroadcastRecipientEventType =
  (typeof BROADCAST_RECIPIENT_EVENT_TYPES)[number];

export type BroadcastRecipientView = {
  bouncedAt: Date | null;
  clickedAt: Date | null;
  complainedAt: Date | null;
  contactId: string | null;
  deliveredAt: Date | null;
  email: string;
  messageId: string | null;
  openedAt: Date | null;
  position: number;
  sentAt: Date | null;
  status: BroadcastRecipientStatus;
  unsubscribed: boolean;
};

/** Recipients of whom `type` is true, in SQL so that it covers the whole broadcast. */
function recipientEventCondition(
  type: BroadcastRecipientEventType,
  orgId: string,
): SQL | undefined {
  switch (type) {
    case "sent":
      return isNotNull(messages.sentAt);
    case "suppressed":
      return eq(broadcastRecipients.status, "suppressed");
    case "unsubscribed":
      return or(
        exists(
          db
            .select({ one: sql`1` })
            .from(emailSuppressions)
            .where(
              and(
                eq(emailSuppressions.orgId, orgId),
                eq(emailSuppressions.email, broadcastRecipients.email),
                eq(emailSuppressions.reason, "unsubscribed"),
              ),
            ),
        ),
        exists(
          db
            .select({ one: sql`1` })
            .from(contacts)
            .where(
              and(
                eq(contacts.orgId, orgId),
                eq(contacts.email, broadcastRecipients.email),
                isNotNull(contacts.unsubscribedAt),
              ),
            ),
        ),
      );
    default:
      return exists(
        db
          .select({ one: sql`1` })
          .from(events)
          .where(
            and(
              eq(events.messageId, broadcastRecipients.messageId),
              eq(events.type, type),
            ),
          ),
      );
  }
}

/** The kind of a recipient's latest bounce; null when nothing bounced. */
const latestBounceType = (() => {
  const kind = sql`lower(coalesce(json_extract(${events.data}, '$.bounce_type'), ''))`;
  const classification = sql`lower(coalesce(json_extract(${events.data}, '$.classification'), ''))`;
  return sql`(select case
      when ${kind} = 'permanent' or (${kind} = '' and ${classification} = 'hard_bounce') then 'permanent'
      when ${kind} = 'transient' or (${kind} = '' and ${classification} = 'soft_bounce') then 'transient'
      else 'undetermined'
    end
    from ${events}
    where ${events.messageId} = ${broadcastRecipients.messageId} and ${events.type} = 'bounced'
    order by ${events.createdAt} desc, ${events.sequence} desc
    limit 1)`;
})();

export async function listBroadcastRecipients(input: {
  actorUserId: string | null;
  /** The position of the last recipient already received. */
  after?: number;
  bounceType?: string | null;
  broadcastId: string;
  email?: string | null;
  limit?: number;
  orgId: string;
  type?: string | null;
}): Promise<BroadcastRecipientView[]> {
  if (!input.actorUserId) {
    throw new BroadcastError("MEMBERSHIP_REQUIRED");
  }
  if (!BROADCAST_ID_PATTERN.test(input.broadcastId)) {
    await requireOrganizationPermission({
      actorUserId: input.actorUserId,
      orgId: input.orgId,
      permission: "broadcasts.read",
    });
    throw new BroadcastError("BROADCAST_NOT_FOUND");
  }
  const [[membership], [broadcast]] = await db.batch([
    broadcastMembershipQuery({
      actorUserId: input.actorUserId,
      orgId: input.orgId,
    }),
    db
      .select({ id: broadcasts.id })
      .from(broadcasts)
      .where(
        and(
          eq(broadcasts.id, input.broadcastId),
          eq(broadcasts.orgId, input.orgId),
        ),
      )
      .limit(1),
  ]);
  assertOrganizationRole(membership, "broadcasts.read");
  if (!broadcast) {
    throw new BroadcastError("BROADCAST_NOT_FOUND");
  }

  const eventType =
    input.type !== undefined && input.type !== null
      ? (BROADCAST_RECIPIENT_EVENT_TYPES as readonly string[]).includes(input.type)
        ? (input.type as BroadcastRecipientEventType)
        : null
      : undefined;

  if (input.type !== undefined && input.type !== null && !eventType) {
    throw new BroadcastError("VALIDATION_ERROR", [
      {
        field: "type",
        message: `Must be one of ${BROADCAST_RECIPIENT_EVENT_TYPES.join(", ")}.`,
      },
    ]);
  }

  if (
    typeof input.bounceType === "string" &&
    CONTROL_CHAR_PATTERN.test(input.bounceType)
  ) {
    throw new BroadcastError("VALIDATION_ERROR", [
      {
        field: "bounce_type",
        message: "Must be permanent, transient, or undetermined.",
      },
    ]);
  }
  const bounceType = (input.bounceType ?? "").trim().toLowerCase();
  if (bounceType && !["permanent", "transient", "undetermined"].includes(bounceType)) {
    throw new BroadcastError("VALIDATION_ERROR", [
      {
        field: "bounce_type",
        message: "Must be permanent, transient, or undetermined.",
      },
    ]);
  }
  if (bounceType && eventType && eventType !== "bounced") {
    throw new BroadcastError("VALIDATION_ERROR", [
      { field: "bounce_type", message: "Only applies when type is bounced." },
    ]);
  }
  if (
    typeof input.email === "string" &&
    (CONTROL_CHAR_PATTERN.test(input.email) || input.email.length > 320)
  ) {
    throw new BroadcastError("VALIDATION_ERROR", [
      {
        field: "email",
        message:
          "Enter a recipient filter of at most 320 characters without control characters.",
      },
    ]);
  }
  const emailFilter = (input.email ?? "").trim();
  if (
    input.after !== undefined &&
    !(Number.isSafeInteger(input.after) && input.after >= 0)
  ) {
    throw new BroadcastError("VALIDATION_ERROR", [
      { field: "after", message: "Use the position of the last recipient you received." },
    ]);
  }

  const limit = input.limit ?? 100;
  // Giving fewer than asked for would look like the last page.
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw new BroadcastError("VALIDATION_ERROR", [
      { field: "limit", message: "Must be a whole number from 1 to 100." },
    ]);
  }
  const rows = await db
    .select({
      contactId: broadcastRecipients.contactId,
      email: broadcastRecipients.email,
      messageId: broadcastRecipients.messageId,
      position: broadcastRecipients.position,
      sentAt: messages.sentAt,
      status: broadcastRecipients.status,
    })
    .from(broadcastRecipients)
    .leftJoin(messages, eq(messages.id, broadcastRecipients.messageId))
    .where(
      and(
        eq(broadcastRecipients.broadcastId, input.broadcastId),
        ...(input.after !== undefined ? [gt(broadcastRecipients.position, input.after)] : []),
        ...(emailFilter ? [containsInsensitive(broadcastRecipients.email, emailFilter)] : []),
        ...(eventType ? [recipientEventCondition(eventType, input.orgId)] : []),
        ...(bounceType ? [sql`${latestBounceType} = ${bounceType}`] : []),
      ),
    )
    .orderBy(asc(broadcastRecipients.position))
    .limit(limit);

  const messageIds = [...new Set(rows.map((row) => row.messageId).filter((id) => id !== null))] as string[];
  const emails = [...new Set(rows.map((row) => row.email))];
  let eventRows: Array<{ createdAt: Date; messageId: string; type: string }> = [];
  let suppressionRows: Array<{ email: string }> = [];
  let unsubscribedContactRows: Array<{ email: string }> = [];
  if (emails.length > 0) {
    const emailChunks = jsonChunks(emails);
    const messageIdChunks = jsonChunks(messageIds);
    const eventQueries = messageIdChunks.map((chunk) =>
      db
        .select({
          createdAt: events.createdAt,
          messageId: events.messageId,
          type: events.type,
        })
        .from(events)
        .where(inArray(events.messageId, jsonValuesChunk(chunk)))
        .orderBy(asc(events.createdAt), asc(events.sequence)),
    );
    const suppressionQueries = emailChunks.map((chunk) =>
      db
        .select({ email: emailSuppressions.email })
        .from(emailSuppressions)
        .where(
          and(
            eq(emailSuppressions.orgId, input.orgId),
            eq(emailSuppressions.reason, "unsubscribed"),
            inArray(emailSuppressions.email, jsonValuesChunk(chunk)),
          ),
        ),
    );
    const unsubscribedContactQueries = emailChunks.map((chunk) =>
      db
        .select({ email: contacts.email })
        .from(contacts)
        .where(
          and(
            eq(contacts.orgId, input.orgId),
            isNotNull(contacts.unsubscribedAt),
            inArray(contacts.email, jsonValuesChunk(chunk)),
          ),
        ),
    );
    const queries: BatchStatement[] = [
      ...eventQueries,
      ...suppressionQueries,
      ...unsubscribedContactQueries,
    ];
    const batched = (await db.batch(
      queries as [BatchStatement, ...BatchStatement[]],
    )) as unknown[];
    const eventEnd = eventQueries.length;
    const suppressionEnd = eventEnd + suppressionQueries.length;
    eventRows = (
      batched.slice(0, eventEnd) as Array<typeof eventRows>
    ).flat();
    suppressionRows = (
      batched.slice(eventEnd, suppressionEnd) as Array<typeof suppressionRows>
    ).flat();
    unsubscribedContactRows = (
      batched.slice(suppressionEnd) as Array<typeof unsubscribedContactRows>
    ).flat();
  }

  /** When each message last had each kind of event. */
  const eventTimes = new Map<string, Map<string, Date>>();
  for (const event of eventRows) {
    const times = eventTimes.get(event.messageId) ?? new Map<string, Date>();
    times.set(event.type, event.createdAt);
    eventTimes.set(event.messageId, times);
  }

  const unsubscribedEmails = new Set([
    ...suppressionRows.map((row) => row.email),
    ...unsubscribedContactRows.map((row) => row.email),
  ]);

  return rows.map((row) => {
    const times = row.messageId ? eventTimes.get(row.messageId) : undefined;
    return {
      bouncedAt: times?.get("bounced") ?? null,
      clickedAt: times?.get("clicked") ?? null,
      complainedAt: times?.get("complained") ?? null,
      contactId: row.contactId,
      deliveredAt: times?.get("delivered") ?? null,
      email: row.email,
      messageId: row.messageId,
      openedAt: times?.get("opened") ?? null,
      position: row.position,
      // Being queued is not being sent: it may wait for a limit, or fail.
      sentAt: row.sentAt,
      status: row.status,
      unsubscribed: unsubscribedEmails.has(row.email),
    };
  });
}

function extractLinks(html: string | null, text: string | null): string[] {
  const links = new Set<string>();

  if (html) {
    for (const url of extractHtmlLinks(html)) {
      links.add(url);
    }
  }

  if (text) {
    for (const match of text.matchAll(/https?:\/\/[^\s<>"')]+/gi)) {
      // Twice as long as a link may be, so that trimming is quick for any text.
      const candidate = match[0].slice(0, 4_096).replace(/[.,;!?]+$/, "");
      if (isTrackableUrl(candidate)) {
        links.add(candidate);
      }
    }
  }

  return [...links];
}

export type BroadcastClickedLink = {
  clickCount: number;
  uniqueClicks: number;
  url: string;
};

export async function listBroadcastClickedLinks(input: {
  actorUserId: string | null;
  broadcastId: string;
  limit?: number;
  orgId: string;
}): Promise<BroadcastClickedLink[]> {
  if (!input.actorUserId) {
    throw new BroadcastError("MEMBERSHIP_REQUIRED");
  }
  if (!BROADCAST_ID_PATTERN.test(input.broadcastId)) {
    await requireOrganizationPermission({
      actorUserId: input.actorUserId,
      orgId: input.orgId,
      permission: "broadcasts.read",
    });
    throw new BroadcastError("BROADCAST_NOT_FOUND");
  }
  const [[membership], [broadcast], clickRows] = await db.batch([
    broadcastMembershipQuery({
      actorUserId: input.actorUserId,
      orgId: input.orgId,
    }),
    db
      .select({
        templateHtml: broadcasts.templateHtml,
        templateText: broadcasts.templateText,
      })
      .from(broadcasts)
      .where(
        and(
          eq(broadcasts.id, input.broadcastId),
          eq(broadcasts.orgId, input.orgId),
        ),
      )
      .limit(1),
    db
      .select({
        clickCount: sql<number>`count(distinct ${events.id})`,
        uniqueClicks: sql<number>`count(distinct ${events.messageId})`,
        url: sql<string>`json_extract(${events.data}, '$.url')`,
      })
      .from(events)
      .innerJoin(
        broadcastRecipients,
        eq(broadcastRecipients.messageId, events.messageId),
      )
      .where(
        and(
          eq(broadcastRecipients.broadcastId, input.broadcastId),
          eq(events.type, "clicked"),
          sql`json_type(${events.data}, '$.url') = 'text'`,
          sql`length(json_extract(${events.data}, '$.url')) > 0`,
        ),
      )
      .groupBy(sql`json_extract(${events.data}, '$.url')`),
  ]);
  assertOrganizationRole(membership, "broadcasts.read");
  if (!broadcast) {
    throw new BroadcastError("BROADCAST_NOT_FOUND");
  }

  const limit = boundedLimit(input.limit);
  const templateLinks = extractLinks(broadcast.templateHtml, broadcast.templateText);

  const uniqueClicksByUrl = new Map<string, number>();
  const totalClicksByUrl = new Map<string, number>();
  for (const row of clickRows) {
    const url = typeof row.url === "string" ? row.url : "";
    if (!url) continue;
    totalClicksByUrl.set(url, Number(row.clickCount) || 0);
    uniqueClicksByUrl.set(url, Number(row.uniqueClicks) || 0);
  }

  const templateLinkSet = new Set(templateLinks);
  const dynamicClickedLinks = [...totalClicksByUrl.keys()]
    .filter((url) => !templateLinkSet.has(url))
    .sort(
      (left, right) =>
        (totalClicksByUrl.get(right) ?? 0) - (totalClicksByUrl.get(left) ?? 0) ||
        left.localeCompare(right),
    );
  const links = [...templateLinks, ...dynamicClickedLinks].slice(0, limit);

  return links.map((url) => ({
    clickCount: totalClicksByUrl.get(url) ?? 0,
    uniqueClicks: uniqueClicksByUrl.get(url) ?? 0,
    url,
  }));
}
