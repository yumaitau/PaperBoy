import {
  and,
  asc,
  count,
  desc,
  eq,
  exists,
  gte,
  inArray,
  isNotNull,
  max,
  min,
  ne,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import { db } from "@/db";
import {
  events,
  orgMembers,
  webhookDeliveries,
  webhookEndpoints,
} from "@/db/schema";
import {
  isOrgRole,
  requirePermission,
  rolesWithPermission,
  type OrgPermission,
} from "@/lib/authorization";
import { requestWebhookJob, requestWebhookJobs } from "@/lib/job-queue";
import {
  WEBHOOK_DELIVERY_STATUSES,
  WebhookError,
  configuredWebhookEncryptionKey,
  createWebhookSigningSecret,
  encryptWebhookSigningSecret,
  parseWebhookConfigurationInput,
} from "@/lib/webhook-core";
import { WEBHOOK_RETRY_DELAYS_MS } from "@/lib/webhook-worker-core";

export type WebhookEndpointRecord = {
  createdAt: Date;
  enabled: boolean;
  id: string;
  updatedAt: Date;
  url: string;
};

export type WebhookConfigurationResult = {
  endpoint: WebhookEndpointRecord;
  signingSecret: string | null;
};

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

function assertWebhookPermission(
  membership: { role: string } | undefined,
  permission: OrgPermission,
): void {
  if (!membership || !isOrgRole(membership.role)) {
    throw new WebhookError("MEMBERSHIP_REQUIRED");
  }

  requirePermission(membership.role, permission);
}

async function requireWebhookPermission(input: {
  actorUserId: string | null;
  orgId: string;
  permission: OrgPermission;
}): Promise<void> {
  if (!input.actorUserId) {
    throw new WebhookError("MEMBERSHIP_REQUIRED");
  }

  const [membership] = await membershipQuery({
    actorUserId: input.actorUserId,
    orgId: input.orgId,
  });
  assertWebhookPermission(membership, input.permission);
}

function endpointFromRow(
  row: typeof webhookEndpoints.$inferSelect,
): WebhookEndpointRecord {
  return {
    createdAt: row.createdAt,
    enabled: row.enabled,
    id: row.id,
    updatedAt: row.updatedAt,
    url: row.url,
  };
}

export async function getWebhookEndpoint(input: {
  actorUserId: string | null;
  orgId: string;
}): Promise<WebhookEndpointRecord | null> {
  if (!input.actorUserId) {
    throw new WebhookError("MEMBERSHIP_REQUIRED");
  }
  const [[membership], [endpoint]] = await db.batch([
    membershipQuery({ actorUserId: input.actorUserId, orgId: input.orgId }),
    db
      .select()
      .from(webhookEndpoints)
      .where(eq(webhookEndpoints.orgId, input.orgId))
      .orderBy(asc(webhookEndpoints.createdAt), asc(webhookEndpoints.id))
      .limit(1),
  ]);
  assertWebhookPermission(membership, "webhooks.read");
  return endpoint ? endpointFromRow(endpoint) : null;
}

export async function configureWebhookEndpoint(input: {
  actorUserId: string | null;
  allowInsecureLoopback?: boolean;
  encryptionKey?: Buffer;
  now?: Date;
  orgId: string;
  payload: unknown;
}): Promise<WebhookConfigurationResult> {
  const actorUserId = input.actorUserId;

  if (!actorUserId) {
    throw new WebhookError("MEMBERSHIP_REQUIRED");
  }

  // Authorization is a plain read (D1 has no row locks); the conditional insert
  // below keeps two calls at once from making two endpoints.
  const [[membership], endpoints] = await db.batch([
    membershipQuery({ actorUserId, orgId: input.orgId }),
    db
      .select({ id: webhookEndpoints.id, url: webhookEndpoints.url })
      .from(webhookEndpoints)
      .where(eq(webhookEndpoints.orgId, input.orgId))
      .orderBy(asc(webhookEndpoints.createdAt), asc(webhookEndpoints.id)),
  ]);
  assertWebhookPermission(membership, "webhooks.manage");
  const { url } = parseWebhookConfigurationInput(input.payload, {
    allowInsecureLoopback:
      input.allowInsecureLoopback ?? process.env.NODE_ENV !== "production",
  });
  const now = input.now ?? new Date();

  const actorAuthorized = actorHasWebhookPermission(
    { actorUserId, orgId: input.orgId },
    "webhooks.manage",
  );

  const updateExisting = async (endpointId: string) => {
    const [[currentMembership], [updated]] = await db.batch([
      membershipQuery({ actorUserId, orgId: input.orgId }),
      db
        .update(webhookEndpoints)
        .set({ updatedAt: now, url })
        .where(
          and(
            eq(webhookEndpoints.id, endpointId),
            eq(webhookEndpoints.orgId, input.orgId),
            actorAuthorized,
          ),
        )
        .returning(),
    ]);
    assertWebhookPermission(currentMembership, "webhooks.manage");

    if (!updated) {
      throw new WebhookError("WEBHOOK_NOT_FOUND");
    }

    return { endpoint: endpointFromRow(updated), signingSecret: null };
  };

  // Changing the address of any one of several would take away its receiver's events.
  const existing =
    endpoints.length > 1 ? endpoints.find((endpoint) => endpoint.url === url) : endpoints[0];
  if (existing) {
    return updateExisting(existing.id);
  }
  if (endpoints.length > 0) {
    throw new WebhookError("SEVERAL_WEBHOOKS");
  }

  const id = crypto.randomUUID();
  const signingSecret = createWebhookSigningSecret();
  const encryptedSecret = encryptWebhookSigningSecret({
    context: { endpointId: id, orgId: input.orgId },
    encryptionKey:
      input.encryptionKey ?? configuredWebhookEncryptionKey(),
    secret: signingSecret,
  });
  // Insert only while the actor still has webhooks.manage and the organisation
  // still has no endpoint, so concurrent configure calls cannot create two.
  const [[currentMembership], inserted] = await db.batch([
    membershipQuery({ actorUserId, orgId: input.orgId }),
    db.values<[string]>(sql`
      insert into ${webhookEndpoints}
        (id, org_id, created_by_user_id, url, enabled, encrypted_secret, created_at, updated_at)
      select ${id}, ${input.orgId}, ${actorUserId}, ${url}, 1, ${encryptedSecret},
             ${now.getTime()}, ${now.getTime()}
      where ${actorAuthorized}
        and not exists (
          select 1 from ${webhookEndpoints} where ${webhookEndpoints.orgId} = ${input.orgId}
        )
      returning id
    `),
  ]);
  assertWebhookPermission(currentMembership, "webhooks.manage");

  if (inserted.length === 0) {
    const [raced] = await db
      .select({ id: webhookEndpoints.id })
      .from(webhookEndpoints)
      .where(eq(webhookEndpoints.orgId, input.orgId))
      .orderBy(asc(webhookEndpoints.createdAt), asc(webhookEndpoints.id))
      .limit(1);
    if (!raced) {
      throw new Error("Webhook endpoint insert returned no row.");
    }
    return updateExisting(raced.id);
  }

  return {
    endpoint: {
      createdAt: now,
      enabled: true,
      id,
      updatedAt: now,
      url,
    },
    signingSecret,
  };
}

export type WebhookEventRecord = {
  attemptCount: number;
  createdAt: Date;
  deliveredAt: Date | null;
  endpointId: string;
  eventType: string | null;
  failedAt: Date | null;
  failureReason: string | null;
  id: string;
  lastAttemptAt: Date | null;
  lastErrorCode: string | null;
  /** When a queued event is next tried. */
  nextAttemptAt: Date;
  responseStatus: number | null;
  status: string;
  updatedAt: Date;
  url: string;
};

export type WebhookEventAttempt = {
  attemptCount: number;
  attemptedAt: Date | null;
  failureReason: string | null;
  lastErrorCode: string | null;
  responseStatus: number | null;
  status: string;
};

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function actorHasWebhookPermission(
  input: { actorUserId: string; orgId: string },
  permission: OrgPermission,
) {
  return sql`exists (select 1 from ${orgMembers}
    where ${orgMembers.orgId} = ${input.orgId}
      and ${orgMembers.userId} = ${input.actorUserId}
      and ${inArray(orgMembers.role, rolesWithPermission(permission))})`;
}

function parseEnabled(value: unknown): boolean | undefined {
  if (value === undefined) return undefined;
  if (value === true || value === false) return value;
  throw new WebhookError("INVALID_INPUT");
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

const WEBHOOK_MUTATION_FIELDS = new Set(["enabled", "url"]);

function requireKnownWebhookFields(body: Record<string, unknown>): void {
  if (Object.keys(body).some((field) => !WEBHOOK_MUTATION_FIELDS.has(field))) {
    throw new WebhookError("INVALID_INPUT");
  }
}

export async function createWebhook(input: {
  actorUserId: string | null;
  encryptionKey?: Buffer;
  now?: Date;
  orgId: string;
  payload: unknown;
}): Promise<WebhookConfigurationResult> {
  if (!input.actorUserId) {
    throw new WebhookError("MEMBERSHIP_REQUIRED");
  }
  const actorUserId = input.actorUserId;

  let url: string;
  let enabled: boolean;
  let id: string;
  let signingSecret: string;
  let encryptedSecret: string;
  try {
    if (!isPlainObject(input.payload)) {
      throw new WebhookError("INVALID_INPUT");
    }

    const body = input.payload;
    requireKnownWebhookFields(body);
    ({ url } = parseWebhookConfigurationInput(
      { url: body["url"] },
      { allowInsecureLoopback: process.env.NODE_ENV !== "production" },
    ));
    enabled = parseEnabled(body["enabled"]) ?? true;
    id = crypto.randomUUID();
    signingSecret = createWebhookSigningSecret();
    encryptedSecret = encryptWebhookSigningSecret({
      context: { endpointId: id, orgId: input.orgId },
      encryptionKey: input.encryptionKey ?? configuredWebhookEncryptionKey(),
      secret: signingSecret,
    });
  } catch (error) {
    await requireWebhookPermission({
      actorUserId,
      orgId: input.orgId,
      permission: "webhooks.manage",
    });
    throw error;
  }

  const now = input.now ?? new Date();
  const actorAuthorized = actorHasWebhookPermission(
    { actorUserId, orgId: input.orgId },
    "webhooks.manage",
  );
  const [[membership], , [created]] = await db.batch([
    membershipQuery({ actorUserId, orgId: input.orgId }),
    db.run(sql`
      insert into ${webhookEndpoints}
        (id, org_id, created_by_user_id, url, enabled, encrypted_secret, created_at, updated_at)
      select ${id}, ${input.orgId}, ${actorUserId}, ${url}, ${enabled ? 1 : 0},
             ${encryptedSecret}, ${now.getTime()}, ${now.getTime()}
      where ${actorAuthorized}
    `),
    db
      .select()
      .from(webhookEndpoints)
      .where(eq(webhookEndpoints.id, id))
      .limit(1),
  ]);
  assertWebhookPermission(membership, "webhooks.manage");

  if (!created) {
    throw new Error("Webhook endpoint insert returned no row.");
  }

  return { endpoint: endpointFromRow(created), signingSecret };
}

export async function listWebhooks(input: {
  actorUserId: string | null;
  orgId: string;
}): Promise<WebhookEndpointRecord[]> {
  if (!input.actorUserId) {
    throw new WebhookError("MEMBERSHIP_REQUIRED");
  }
  const [[membership], rows] = await db.batch([
    membershipQuery({ actorUserId: input.actorUserId, orgId: input.orgId }),
    db
      .select()
      .from(webhookEndpoints)
      .where(eq(webhookEndpoints.orgId, input.orgId))
      .orderBy(asc(webhookEndpoints.createdAt), asc(webhookEndpoints.id)),
  ]);
  assertWebhookPermission(membership, "webhooks.read");

  return rows.map(endpointFromRow);
}

export async function getWebhook(input: {
  actorUserId: string | null;
  orgId: string;
  webhookId: string;
}): Promise<WebhookEndpointRecord> {
  if (!input.actorUserId) {
    throw new WebhookError("MEMBERSHIP_REQUIRED");
  }
  if (!UUID_PATTERN.test(input.webhookId)) {
    await requireWebhookPermission({ ...input, permission: "webhooks.read" });
    throw new WebhookError("WEBHOOK_NOT_FOUND");
  }

  const [[membership], [row]] = await db.batch([
    membershipQuery({ actorUserId: input.actorUserId, orgId: input.orgId }),
    db
      .select()
      .from(webhookEndpoints)
      .where(
        and(
          eq(webhookEndpoints.id, input.webhookId),
          eq(webhookEndpoints.orgId, input.orgId),
        ),
      )
      .limit(1),
  ]);
  assertWebhookPermission(membership, "webhooks.read");

  if (!row) {
    throw new WebhookError("WEBHOOK_NOT_FOUND");
  }

  return endpointFromRow(row);
}

export async function updateWebhook(input: {
  actorUserId: string | null;
  orgId: string;
  payload: unknown;
  webhookId: string;
}): Promise<WebhookConfigurationResult> {
  if (!input.actorUserId) {
    throw new WebhookError("MEMBERSHIP_REQUIRED");
  }
  if (!UUID_PATTERN.test(input.webhookId)) {
    await requireWebhookPermission({
      actorUserId: input.actorUserId,
      orgId: input.orgId,
      permission: "webhooks.manage",
    });
    throw new WebhookError("WEBHOOK_NOT_FOUND");
  }

  let patch: { enabled?: boolean; updatedAt: Date; url?: string };
  try {
    if (!isPlainObject(input.payload)) {
      throw new WebhookError("INVALID_INPUT");
    }

    const body = input.payload;
    requireKnownWebhookFields(body);
    patch = { updatedAt: new Date() };

    if (Object.hasOwn(body, "url")) {
      const { url } = parseWebhookConfigurationInput(
        { url: body["url"] },
        { allowInsecureLoopback: process.env.NODE_ENV !== "production" },
      );
      patch.url = url;
    }

    if (Object.hasOwn(body, "enabled")) {
      const enabled = parseEnabled(body["enabled"]);
      if (enabled === undefined) {
        throw new WebhookError("INVALID_INPUT");
      }
      patch.enabled = enabled;
    }

    if (patch.url === undefined && patch.enabled === undefined) {
      throw new WebhookError("INVALID_INPUT");
    }
  } catch (error) {
    await requireWebhookPermission({
      actorUserId: input.actorUserId,
      orgId: input.orgId,
      permission: "webhooks.manage",
    });
    throw error;
  }

  const [[membership], [updated]] = await db.batch([
    membershipQuery({ actorUserId: input.actorUserId, orgId: input.orgId }),
    db
      .update(webhookEndpoints)
      .set(patch)
      .where(
        and(
          eq(webhookEndpoints.id, input.webhookId),
          eq(webhookEndpoints.orgId, input.orgId),
          actorHasWebhookPermission(
            { actorUserId: input.actorUserId, orgId: input.orgId },
            "webhooks.manage",
          ),
        ),
      )
      .returning(),
  ]);
  assertWebhookPermission(membership, "webhooks.manage");

  if (!updated) {
    throw new WebhookError("WEBHOOK_NOT_FOUND");
  }

  return { endpoint: endpointFromRow(updated), signingSecret: null };
}

/**
 * Give an endpoint another signing secret, for when the old one may have got out.
 * Everything sent from now on is signed with it, also what was waiting.
 */
export async function replaceWebhookSecret(input: {
  actorUserId: string;
  encryptionKey?: Buffer;
  orgId: string;
  webhookId: string;
}): Promise<WebhookConfigurationResult> {
  await requireWebhookPermission({ ...input, permission: "webhooks.manage" });
  if (!UUID_PATTERN.test(input.webhookId)) throw new WebhookError("WEBHOOK_NOT_FOUND");
  const signingSecret = createWebhookSigningSecret();
  const encryptedSecret = encryptWebhookSigningSecret({
    context: { endpointId: input.webhookId, orgId: input.orgId },
    encryptionKey: input.encryptionKey ?? configuredWebhookEncryptionKey(),
    secret: signingSecret,
  });
  const [[membership], [updated]] = await db.batch([
    membershipQuery({ actorUserId: input.actorUserId, orgId: input.orgId }),
    db
      .update(webhookEndpoints)
      .set({ encryptedSecret, updatedAt: new Date() })
      .where(
        and(
          eq(webhookEndpoints.id, input.webhookId),
          eq(webhookEndpoints.orgId, input.orgId),
          actorHasWebhookPermission(
            { actorUserId: input.actorUserId, orgId: input.orgId },
            "webhooks.manage",
          ),
        ),
      )
      .returning(),
  ]);
  assertWebhookPermission(membership, "webhooks.manage");
  if (!updated) throw new WebhookError("WEBHOOK_NOT_FOUND");
  return { endpoint: endpointFromRow(updated), signingSecret };
}

export async function deleteWebhook(input: {
  actorUserId: string | null;
  orgId: string;
  webhookId: string;
}): Promise<void> {
  if (!input.actorUserId) {
    throw new WebhookError("MEMBERSHIP_REQUIRED");
  }
  if (!UUID_PATTERN.test(input.webhookId)) {
    await requireWebhookPermission({ ...input, permission: "webhooks.delete" });
    throw new WebhookError("WEBHOOK_NOT_FOUND");
  }

  const actorAuthorized = actorHasWebhookPermission(
    { actorUserId: input.actorUserId, orgId: input.orgId },
    "webhooks.delete",
  );
  const endpoint = and(
    eq(webhookEndpoints.id, input.webhookId),
    eq(webhookEndpoints.orgId, input.orgId),
  );
  // One atomic batch. Membership check runs alongside guarded queued-delivery
  // and endpoint deletes, so an unauthorized or not-found delete changes nothing.
  const [[membership], , deleted] = await db.batch([
    membershipQuery({ actorUserId: input.actorUserId, orgId: input.orgId }),
    db
      .delete(webhookDeliveries)
      .where(
        and(
          eq(webhookDeliveries.endpointId, input.webhookId),
          eq(webhookDeliveries.orgId, input.orgId),
          inArray(webhookDeliveries.status, ["queued"]),
          actorAuthorized,
          exists(db.select({ one: sql`1` }).from(webhookEndpoints).where(endpoint)),
        ),
      ),
    db
      .delete(webhookEndpoints)
      .where(and(endpoint, actorAuthorized))
      .returning({ id: webhookEndpoints.id }),
  ]);
  assertWebhookPermission(membership, "webhooks.delete");

  if (deleted.length !== 1) {
    throw new WebhookError("WEBHOOK_NOT_FOUND");
  }
}

const deliverySelection = {
  attemptCount: webhookDeliveries.attemptCount,
  createdAt: webhookDeliveries.createdAt,
  deliveredAt: webhookDeliveries.deliveredAt,
  endpointId: webhookDeliveries.endpointId,
  failedAt: webhookDeliveries.failedAt,
  failureReason: webhookDeliveries.failureReason,
  id: webhookDeliveries.id,
  lastAttemptAt: webhookDeliveries.lastAttemptAt,
  lastErrorCode: webhookDeliveries.lastErrorCode,
  nextAttemptAt: webhookDeliveries.nextAttemptAt,
  responseStatus: webhookDeliveries.responseStatus,
  status: webhookDeliveries.status,
  updatedAt: webhookDeliveries.updatedAt,
  url: webhookDeliveries.url,
};

type DeliveryRow = {
  attemptCount: number;
  createdAt: Date;
  deliveredAt: Date | null;
  endpointId: string;
  failedAt: Date | null;
  failureReason: string | null;
  id: string;
  lastAttemptAt: Date | null;
  lastErrorCode: string | null;
  /** When a queued event is next tried. */
  nextAttemptAt: Date;
  responseStatus: number | null;
  status: string;
  updatedAt: Date;
  url: string;
};

function toEventRecord(row: DeliveryRow, eventType: string | null): WebhookEventRecord {
  return { ...row, eventType };
}

function endpointByIdQuery(orgId: string, webhookId: string) {
  return db
    .select()
    .from(webhookEndpoints)
    .where(
      and(
        eq(webhookEndpoints.id, webhookId),
        eq(webhookEndpoints.orgId, orgId),
      ),
    )
    .limit(1);
}

const isRetrying = and(
  inArray(webhookDeliveries.status, ["queued", "sending"]),
  isNotNull(webhookDeliveries.failureReason),
);
const isRefused = or(eq(webhookDeliveries.status, "failed"), isRetrying);

export type WebhookHealth = {
  accepted: number;
  failed: number;
  lastAcceptedAt: Date | null;
  retrying: number;
};

/** How long after it happened an event can still be tried for the last time. */
const TRIED_FOR_MS = WEBHOOK_RETRY_DELAYS_MS.reduce((sum, delay) => sum + delay, 60 * 60_000);

/**
 * How events fared in the last 24 hours, by endpoint. Quiet endpoints are absent. An
 * event is given up more than a day after it happened, so failures count from then.
 */
export async function getWebhookHealth(input: {
  actorUserId: string | null;
  now?: Date;
  orgId: string;
}): Promise<Map<string, WebhookHealth>> {
  if (!input.actorUserId) {
    throw new WebhookError("MEMBERSHIP_REQUIRED");
  }
  const since = new Date((input.now ?? new Date()).getTime() - 24 * 60 * 60 * 1000);
  const isRecent = gte(webhookDeliveries.createdAt, since);
  const [[membership], rows] = await db.batch([
    membershipQuery({ actorUserId: input.actorUserId, orgId: input.orgId }),
    db
      .select({
        accepted: sql<number>`count(case when ${gte(webhookDeliveries.deliveredAt, since)} then 1 end)`,
        endpointId: webhookDeliveries.endpointId,
        failed: sql<number>`count(case when ${or(isRecent, gte(webhookDeliveries.failedAt, since))} then ${webhookDeliveries.failedAt} end)`,
        lastAcceptedAt: max(webhookDeliveries.deliveredAt),
        recent: sql<number>`count(case when ${isRecent} then 1 end)`,
        retrying: sql<number>`count(case when ${isRetrying} then 1 end)`,
      })
      .from(webhookDeliveries)
      .where(
        and(
          eq(webhookDeliveries.orgId, input.orgId),
          gte(webhookDeliveries.createdAt, new Date(since.getTime() - TRIED_FOR_MS)),
        ),
      )
      .groupBy(webhookDeliveries.endpointId),
  ]);
  assertWebhookPermission(membership, "webhooks.read");
  return new Map(
    rows
      .filter(({ accepted, failed, recent, retrying }) => accepted + failed + recent + retrying > 0)
      .map(({ endpointId, recent: _recent, ...health }) => [
        endpointId,
        { ...health, lastAcceptedAt: health.accepted > 0 ? health.lastAcceptedAt : null },
      ]),
  );
}

export async function listWebhookEvents(input: {
  actorUserId: string | null;
  /** The ID of the last event already received from this list. */
  after?: string;
  limit?: number;
  orgId: string;
  /** Only events that failed, or were refused and are being retried. */
  refusedOnly?: boolean;
  status?: string;
  webhookId: string;
}): Promise<WebhookEventRecord[]> {
  if (!input.actorUserId) {
    throw new WebhookError("MEMBERSHIP_REQUIRED");
  }
  if (!UUID_PATTERN.test(input.webhookId)) {
    await requireWebhookPermission({ ...input, permission: "webhooks.read" });
    throw new WebhookError("WEBHOOK_NOT_FOUND");
  }
  const limit = Number.isSafeInteger(input.limit)
    ? Math.max(1, Math.min(input.limit as number, 100))
    : 100;
  const status = WEBHOOK_DELIVERY_STATUSES.find((value) => value === input.status);
  const inScope = and(
    eq(webhookDeliveries.orgId, input.orgId),
    eq(webhookDeliveries.endpointId, input.webhookId),
  );
  let start: SQL | undefined;
  if (input.after || (input.status !== undefined && !status)) {
    const [[membership], [endpoint], [last]] = await db.batch([
      membershipQuery({ actorUserId: input.actorUserId, orgId: input.orgId }),
      endpointByIdQuery(input.orgId, input.webhookId),
      db
        .select({ createdAt: webhookDeliveries.createdAt, id: webhookDeliveries.id })
        .from(webhookDeliveries)
        .where(and(eq(webhookDeliveries.id, input.after ?? ""), inScope))
        .limit(1),
    ]);
    assertWebhookPermission(membership, "webhooks.read");
    if (!endpoint) throw new WebhookError("WEBHOOK_NOT_FOUND");
    if (!last || (input.status !== undefined && !status)) {
      throw new WebhookError("INVALID_LIST_FILTER");
    }
    start = sql`(${webhookDeliveries.createdAt}, ${webhookDeliveries.id}) < (${last.createdAt.getTime()}, ${last.id})`;
  }

  const [[membership], [endpoint], rows] = await db.batch([
    membershipQuery({ actorUserId: input.actorUserId, orgId: input.orgId }),
    endpointByIdQuery(input.orgId, input.webhookId),
    db
      .select({
        ...deliverySelection,
        eventType: events.type,
        receivedEmailId: webhookDeliveries.receivedEmailId,
      })
      .from(webhookDeliveries)
      .leftJoin(events, eq(events.id, webhookDeliveries.eventId))
      .where(
        and(
          inScope,
          status ? eq(webhookDeliveries.status, status) : undefined,
          input.refusedOnly ? isRefused : undefined,
          start,
        ),
      )
      .orderBy(desc(webhookDeliveries.createdAt), desc(webhookDeliveries.id))
      .limit(limit),
  ]);
  assertWebhookPermission(membership, "webhooks.read");
  if (!endpoint) {
    throw new WebhookError("WEBHOOK_NOT_FOUND");
  }

  return rows.map((row) =>
    toEventRecord(
      {
        attemptCount: row.attemptCount,
        createdAt: row.createdAt,
        deliveredAt: row.deliveredAt,
        endpointId: row.endpointId,
        failedAt: row.failedAt,
        failureReason: row.failureReason,
        id: row.id,
        lastAttemptAt: row.lastAttemptAt,
        lastErrorCode: row.lastErrorCode,
        nextAttemptAt: row.nextAttemptAt,
        responseStatus: row.responseStatus,
        status: row.status,
        updatedAt: row.updatedAt,
        url: row.url,
      },
      row.eventType ?? (row.receivedEmailId ? "received" : null),
    ),
  );
}

export async function getWebhookEvent(input: {
  actorUserId: string | null;
  eventId: string;
  orgId: string;
  webhookId: string;
}): Promise<WebhookEventRecord> {
  if (!input.actorUserId) {
    throw new WebhookError("MEMBERSHIP_REQUIRED");
  }
  if (!UUID_PATTERN.test(input.webhookId)) {
    await requireWebhookPermission({ ...input, permission: "webhooks.read" });
    throw new WebhookError("WEBHOOK_NOT_FOUND");
  }
  if (!UUID_PATTERN.test(input.eventId)) {
    const [[membership], [endpoint]] = await db.batch([
      membershipQuery({ actorUserId: input.actorUserId, orgId: input.orgId }),
      endpointByIdQuery(input.orgId, input.webhookId),
    ]);
    assertWebhookPermission(membership, "webhooks.read");
    if (!endpoint) {
      throw new WebhookError("WEBHOOK_NOT_FOUND");
    }
    throw new WebhookError("EVENT_NOT_FOUND");
  }

  const [[membership], [endpoint], [row]] = await db.batch([
    membershipQuery({ actorUserId: input.actorUserId, orgId: input.orgId }),
    endpointByIdQuery(input.orgId, input.webhookId),
    db
      .select({
        ...deliverySelection,
        eventType: events.type,
        receivedEmailId: webhookDeliveries.receivedEmailId,
      })
      .from(webhookDeliveries)
      .leftJoin(events, eq(events.id, webhookDeliveries.eventId))
      .where(
        and(
          eq(webhookDeliveries.id, input.eventId),
          eq(webhookDeliveries.orgId, input.orgId),
          eq(webhookDeliveries.endpointId, input.webhookId),
        ),
      )
      .limit(1),
  ]);
  assertWebhookPermission(membership, "webhooks.read");
  if (!endpoint) {
    throw new WebhookError("WEBHOOK_NOT_FOUND");
  }

  if (!row) {
    throw new WebhookError("EVENT_NOT_FOUND");
  }

  return toEventRecord(
    {
      attemptCount: row.attemptCount,
      createdAt: row.createdAt,
      deliveredAt: row.deliveredAt,
      endpointId: row.endpointId,
      failedAt: row.failedAt,
      failureReason: row.failureReason,
      id: row.id,
      lastAttemptAt: row.lastAttemptAt,
      lastErrorCode: row.lastErrorCode,
      nextAttemptAt: row.nextAttemptAt,
      responseStatus: row.responseStatus,
      status: row.status,
      updatedAt: row.updatedAt,
      url: row.url,
    },
    row.eventType ?? (row.receivedEmailId ? "received" : null),
  );
}

/** A delivery as it was before its first attempt, so it gets all of them again. */
function startOver(endpoint: { encryptedSecret: string; url: string }, now: Date) {
  return {
    attemptCount: 0,
    deliveredAt: null,
    encryptedSecret: endpoint.encryptedSecret,
    failedAt: null,
    failureReason: null,
    lastErrorCode: null,
    leaseExpiresAt: null,
    nextAttemptAt: now,
    responseStatus: null,
    status: "queued" as const,
    updatedAt: now,
    url: endpoint.url,
    workerId: null,
  };
}

function endpointIsOn(input: { orgId: string; webhookId: string }) {
  return exists(
    db
      .select({ one: sql`1` })
      .from(webhookEndpoints)
      .where(
        and(
          eq(webhookEndpoints.id, input.webhookId),
          eq(webhookEndpoints.orgId, input.orgId),
          eq(webhookEndpoints.enabled, true),
        ),
      ),
  );
}

export async function replayWebhookEvent(input: {
  actorUserId: string | null;
  eventId: string;
  now?: Date;
  orgId: string;
  webhookId: string;
}): Promise<WebhookEventRecord> {
  if (!input.actorUserId) {
    throw new WebhookError("MEMBERSHIP_REQUIRED");
  }
  if (!UUID_PATTERN.test(input.webhookId)) {
    await requireWebhookPermission({ ...input, permission: "webhooks.manage" });
    throw new WebhookError("WEBHOOK_NOT_FOUND");
  }

  const now = input.now ?? new Date();

  const [[membership], [endpoint]] = await db.batch([
    membershipQuery({ actorUserId: input.actorUserId, orgId: input.orgId }),
    endpointByIdQuery(input.orgId, input.webhookId),
  ]);
  assertWebhookPermission(membership, "webhooks.manage");

  if (!endpoint) {
    throw new WebhookError("WEBHOOK_NOT_FOUND");
  }

  if (!endpoint.enabled) {
    throw new WebhookError("ENDPOINT_DISABLED");
  }

  if (!UUID_PATTERN.test(input.eventId)) {
    throw new WebhookError("EVENT_NOT_FOUND");
  }

  const scoped = and(
    eq(webhookDeliveries.id, input.eventId),
    eq(webhookDeliveries.orgId, input.orgId),
    eq(webhookDeliveries.endpointId, input.webhookId),
  );
  const actorAuthorized = actorHasWebhookPermission(
    { actorUserId: input.actorUserId, orgId: input.orgId },
    "webhooks.manage",
  );
  // The `status <> 'sending'`, actor permission, and enabled-endpoint guards
  // replace row locks: a delivery a worker holds right now is never requeued
  // underneath it, and a concurrently demoted actor or disabled/deleted endpoint
  // cannot replay. Batch the event-type lookup in the same round trip to avoid a third D1 hop.
  const [[requeued], [eventRow]] = await db.batch([
    db
      .update(webhookDeliveries)
      .set(startOver(endpoint, now))
      .where(
        and(
          scoped,
          actorAuthorized,
          ne(webhookDeliveries.status, "sending"),
          endpointIsOn(input),
        ),
      )
      .returning({
        ...deliverySelection,
        eventId: webhookDeliveries.eventId,
        receivedEmailId: webhookDeliveries.receivedEmailId,
      }),
    db
      .select({ type: events.type })
      .from(events)
      .where(
        eq(
          events.id,
          sql`(select "webhook_deliveries"."event_id" from "webhook_deliveries"
            where "webhook_deliveries"."id" = ${input.eventId.toLowerCase()}
              and "webhook_deliveries"."org_id" = ${input.orgId}
              and "webhook_deliveries"."endpoint_id" = ${input.webhookId.toLowerCase()}
            limit 1)`,
        ),
      )
      .limit(1),
  ]);

  if (!requeued) {
    const [[currentMembership], [currentEndpoint], [existing]] = await db.batch([
      membershipQuery({ actorUserId: input.actorUserId, orgId: input.orgId }),
      db
        .select({ enabled: webhookEndpoints.enabled })
        .from(webhookEndpoints)
        .where(
          and(
            eq(webhookEndpoints.id, input.webhookId),
            eq(webhookEndpoints.orgId, input.orgId),
          ),
        )
        .limit(1),
      db
        .select({ id: webhookDeliveries.id })
        .from(webhookDeliveries)
        .where(scoped)
        .limit(1),
    ]);
    assertWebhookPermission(currentMembership, "webhooks.manage");
    if (!currentEndpoint) {
      throw new WebhookError("WEBHOOK_NOT_FOUND");
    }
    if (!currentEndpoint.enabled) {
      throw new WebhookError("ENDPOINT_DISABLED");
    }
    throw new WebhookError(existing ? "EVENT_IN_PROGRESS" : "EVENT_NOT_FOUND");
  }

  requestWebhookJob({
    attemptCount: 0,
    deliveryId: requeued.id,
    runAt: now,
  });

  const eventType = requeued.eventId
    ? (eventRow?.type ?? null)
    : requeued.receivedEmailId
      ? "received"
      : null;

  return toEventRecord(
    {
      attemptCount: requeued.attemptCount,
      createdAt: requeued.createdAt,
      deliveredAt: requeued.deliveredAt,
      endpointId: requeued.endpointId,
      failedAt: requeued.failedAt,
      failureReason: requeued.failureReason,
      id: requeued.id,
      lastAttemptAt: requeued.lastAttemptAt,
      lastErrorCode: requeued.lastErrorCode,
      nextAttemptAt: requeued.nextAttemptAt,
      responseStatus: requeued.responseStatus,
      status: requeued.status,
      updatedAt: requeued.updatedAt,
      url: requeued.url,
    },
    eventType,
  );
}

/** As many as go back on the queue at once, so a long outage is not one huge write. */
export const REPLAY_FAILED_LIMIT = 1_000;

function failedEvents(input: { orgId: string; webhookId: string }) {
  return and(
    eq(webhookDeliveries.orgId, input.orgId),
    eq(webhookDeliveries.endpointId, input.webhookId),
    eq(webhookDeliveries.status, "failed"),
  );
}

/** How many events an endpoint has failed to take, however long ago. */
export async function countFailedWebhookEvents(input: {
  actorUserId: string;
  orgId: string;
  webhookId: string;
}): Promise<{ events: number; oldest: Date | null }> {
  const [[membership], [failed]] = await db.batch([
    membershipQuery(input),
    db
      .select({ events: count(), oldest: min(webhookDeliveries.createdAt) })
      .from(webhookDeliveries)
      .where(failedEvents(input)),
  ]);
  assertWebhookPermission(membership, "webhooks.read");
  return failed ?? { events: 0, oldest: null };
}

/**
 * Send an endpoint everything it has failed to take, oldest first, such as after
 * an outage longer than the retries. `remaining` counts those left for next time.
 */
export async function replayFailedWebhookEvents(input: {
  actorUserId: string;
  now?: Date;
  orgId: string;
  webhookId: string;
}): Promise<{ remaining: number; replayed: number }> {
  const now = input.now ?? new Date();
  const [[membership], [endpoint]] = await db.batch([
    membershipQuery(input),
    endpointByIdQuery(input.orgId, input.webhookId),
  ]);
  assertWebhookPermission(membership, "webhooks.manage");
  if (!endpoint) throw new WebhookError("WEBHOOK_NOT_FOUND");
  if (!endpoint.enabled) throw new WebhookError("ENDPOINT_DISABLED");

  const oldest = db
    .select({ id: webhookDeliveries.id })
    .from(webhookDeliveries)
    .where(failedEvents(input))
    .orderBy(asc(webhookDeliveries.createdAt), asc(webhookDeliveries.id))
    .limit(REPLAY_FAILED_LIMIT);
  // The guards are read again with the write, as they are for a single event.
  const [replayed, [left]] = await db.batch([
    db
      .update(webhookDeliveries)
      .set(startOver(endpoint, now))
      .where(
        and(
          inArray(webhookDeliveries.id, oldest),
          failedEvents(input),
          actorHasWebhookPermission(input, "webhooks.manage"),
          endpointIsOn(input),
        ),
      )
      .returning({ id: webhookDeliveries.id }),
    db.select({ events: count() }).from(webhookDeliveries).where(failedEvents(input)),
  ]);
  requestWebhookJobs(replayed.map(({ id }) => id));
  return { remaining: left?.events ?? 0, replayed: replayed.length };
}

export async function listWebhookEventAttempts(input: {
  actorUserId: string | null;
  eventId: string;
  orgId: string;
  webhookId: string;
}): Promise<WebhookEventAttempt[]> {
  const event = await getWebhookEvent(input);

  if (event.attemptCount === 0 && !event.lastAttemptAt) {
    return [];
  }

  return [
    {
      attemptCount: event.attemptCount,
      attemptedAt: event.lastAttemptAt,
      failureReason: event.failureReason,
      lastErrorCode: event.lastErrorCode,
      responseStatus: event.responseStatus,
      status: event.status,
    },
  ];
}
