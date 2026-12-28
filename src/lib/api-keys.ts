import { and, desc, eq, inArray, isNull, sql, type SQL } from "drizzle-orm";
import { db } from "@/db";
import {
  apiKeyAuditEvents,
  apiKeys,
  broadcasts,
  orgMembers,
  users,
} from "@/db/schema";
import {
  formatApiKeyDisplay,
  generateApiKey,
  isApiKeyEnvironment,
} from "@/lib/api-key-crypto";
import type {
  ApiKeyAuditAction,
  ApiKeyAuditDetails,
} from "@/lib/api-key-audit-core";
import {
  AuthorizationError,
  can,
  isOrgRole,
  ORG_PERMISSIONS,
  requirePermission,
} from "@/lib/authorization";
import type { KeyScopes, OrgPermission, OrgRole } from "@/lib/authorization";

export { authenticateApiKey } from "@/lib/api-key-auth";
export type { ApiKeyPrincipal } from "@/lib/api-key-auth";

export type ApiKeyErrorCode =
  | "EXPIRES_AFTER_CALLING_KEY"
  | "INVALID_ENVIRONMENT"
  | "INVALID_EXPIRY"
  | "INVALID_INPUT"
  | "INVALID_NAME"
  | "INVALID_SCOPES"
  | "KEY_IN_USE"
  | "KEY_NOT_FOUND"
  | "KEY_NOT_REVOKED"
  | "MEMBERSHIP_REQUIRED";

export class ApiKeyError extends Error {
  constructor(readonly code: ApiKeyErrorCode) {
    super(code);
    this.name = "ApiKeyError";
  }
}

/** Which part of a request to make or change a key is wrong, and why. */
export function apiKeyIssue(code: ApiKeyErrorCode): { field: string; message: string } | null {
  switch (code) {
    case "INVALID_NAME":
      return { field: "name", message: "Enter a name of 1-80 characters without control characters." };
    case "INVALID_ENVIRONMENT":
      return {
        field: "environment",
        message: "Must be live or test, and the same as that of the key making this request.",
      };
    case "INVALID_SCOPES":
      return {
        field: "scopes",
        message:
          "List only permissions, such as messages.read, that both your role and the key making this request have.",
      };
    case "INVALID_EXPIRY":
      return { field: "expires_at", message: "Must be a time in the future, such as 2030-01-31T00:00:00Z." };
    case "EXPIRES_AFTER_CALLING_KEY":
      return {
        field: "expires_at",
        message: "The key making this request expires, so a key it creates must expire by the same time.",
      };
    case "INVALID_INPUT":
      return {
        field: "body",
        message: "Send a JSON object with name, environment, scopes, and expires_at, and nothing else.",
      };
    default:
      return null;
  }
}

type BatchStatement = Parameters<typeof db.batch>[0][number];

export type ApiKeyAuditEventInput = typeof apiKeyAuditEvents.$inferInsert;

/** The API key making a key-management call, when the caller is not a console session. */
export type CallingApiKey = {
  apiKeyId?: string;
  environment: string;
  scopes: KeyScopes;
};

/** Key state after an audited change. */
export type ApiKeyAuditSnapshot = {
  environment: string;
  expiresAt: Date | null;
  keyId: string;
  name: string;
  orgId: string;
  scopes: string[] | null;
};

export function apiKeyAuditRow(input: {
  action: ApiKeyAuditAction;
  actorUserId: string;
  apiKeyId: string;
  callingKey?: CallingApiKey;
  details?: ApiKeyAuditDetails;
  key: ApiKeyAuditSnapshot;
}): ApiKeyAuditEventInput {
  return {
    action: input.action,
    actorUserId: input.actorUserId,
    apiKeyId: input.apiKeyId,
    details: input.details ?? null,
    environment: input.key.environment,
    expiresAt: input.key.expiresAt,
    keyName: input.key.name,
    keyPublicId: input.key.keyId,
    orgId: input.key.orgId,
    scopes: input.key.scopes,
    viaApiKeyId: input.callingKey?.apiKeyId ?? null,
  };
}

// Random v4 UUID generated inside SQLite, for rows produced by INSERT ... SELECT.
const SQL_UUID = sql.raw(
  "lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' || " +
    "substr(hex(randomblob(2)), 2) || '-' || " +
    "substr('89ab', 1 + (random() & 3), 1) || " +
    "substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6)))",
);

/**
 * Build the statement that writes one audit row. Callers run it in the same
 * `db.batch([...])` as the change it records, so a change never commits
 * without its event. `onlyIf` guards the insert on the post-change state, so
 * the event is skipped when a guarded write in the batch did nothing.
 */
export function apiKeyAuditStatement(
  event: ApiKeyAuditEventInput,
  onlyIf?: SQL,
): BatchStatement {
  const id = event.id ?? crypto.randomUUID();
  const createdAt = (event.createdAt ?? new Date()).getTime();
  const scopes = event.scopes == null ? null : JSON.stringify(event.scopes);
  const details = event.details == null ? null : JSON.stringify(event.details);
  return db.run(sql`
    insert into ${apiKeyAuditEvents}
      (id, org_id, api_key_id, action, actor_user_id, via_api_key_id, key_name,
       key_public_id, environment, scopes, expires_at, details, created_at)
    select ${id}, ${event.orgId}, ${event.apiKeyId.toLowerCase()}, ${event.action},
      ${event.actorUserId ?? null}, ${event.viaApiKeyId ?? null}, ${event.keyName},
      ${event.keyPublicId}, ${event.environment}, ${scopes},
      ${event.expiresAt ? event.expiresAt.getTime() : null}, ${details}, ${createdAt}
    where ${onlyIf ?? sql`1`}
  `);
}

/**
 * Statements that revoke every live key a member created in an organisation and
 * audit each revocation. Keys act for their creator, so a removed member's keys
 * must stop working. The audit insert runs first and selects the same
 * not-yet-revoked rows the update then revokes; both are guarded by `onlyIf`
 * (for example "the membership row still exists"), so inside one batch they
 * either both apply or both no-op.
 */
export function revokeMemberApiKeysStatements(input: {
  actorUserId: string;
  now: Date;
  onlyIf?: SQL;
  orgId: string;
  userId: string;
}): [BatchStatement, BatchStatement] {
  const guard = input.onlyIf ?? sql`1`;
  const details = JSON.stringify({ reason: "member_removed" });
  const audit = db.run(sql`
    insert into ${apiKeyAuditEvents}
      (id, org_id, api_key_id, action, actor_user_id, via_api_key_id, key_name,
       key_public_id, environment, scopes, expires_at, details, created_at)
    select ${SQL_UUID}, ${apiKeys.orgId}, ${apiKeys.id}, 'revoked',
      ${input.actorUserId}, null, ${apiKeys.name}, ${apiKeys.keyId},
      ${apiKeys.environment}, ${apiKeys.scopes}, ${apiKeys.expiresAt},
      ${details}, ${input.now.getTime()}
    from ${apiKeys}
    where ${apiKeys.orgId} = ${input.orgId}
      and ${apiKeys.createdByUserId} = ${input.userId}
      and ${apiKeys.deletedAt} is null
      and ${apiKeys.revokedAt} is null
      and ${guard}
  `);
  const revoke = db
    .update(apiKeys)
    .set({ revokedAt: input.now })
    .where(
      and(
        eq(apiKeys.orgId, input.orgId),
        eq(apiKeys.createdByUserId, input.userId),
        isNull(apiKeys.deletedAt),
        isNull(apiKeys.revokedAt),
        guard,
      ),
    );
  return [audit, revoke];
}

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** SQL predicate: the key row still holds the name and scopes read earlier. */
function keyUnchanged(
  apiKeyId: string,
  snapshot: { name: string; orgId: string; scopes: string[] | null },
): SQL {
  const scopes = snapshot.scopes === null ? null : JSON.stringify(snapshot.scopes);
  return sql`exists (select 1 from ${apiKeys}
    where ${eq(apiKeys.id, apiKeyId)}
      and ${apiKeys.orgId} = ${snapshot.orgId}
      and ${apiKeys.deletedAt} is null
      and ${apiKeys.name} = ${snapshot.name}
      and json(${apiKeys.scopes}) is json(${scopes}))`;
}

// Guarded writes that lose a race re-read state and retry a bounded number of
// times; this replaces the row locks PostgreSQL used to serialise them.
const OPTIMISTIC_ATTEMPTS = 3;

function effectivePermissions(role: OrgRole, scopes: OrgPermission[] | null) {
  return scopes ?? ORG_PERMISSIONS.filter((permission) => can(role, permission));
}

// A key may only hand out what it already holds: a narrowly scoped key must not
// mint or widen keys to its creator's full role.
function boundByCallingKey(
  scopes: OrgPermission[] | null,
  callingKey: CallingApiKey | undefined,
): OrgPermission[] | null {
  if (!callingKey?.scopes) return scopes;
  if (scopes === null) return [...callingKey.scopes];
  if (!scopes.every((scope) => callingKey.scopes?.includes(scope))) {
    throw new ApiKeyError("INVALID_SCOPES");
  }
  return scopes;
}

const ROLE_RANK: Record<OrgRole, number> = { member: 0, agency: 1, admin: 2, owner: 3 };
const ROLES_AT_OR_BELOW: Record<OrgRole, readonly OrgRole[]> = {
  member: ["member"],
  agency: ["member", "agency"],
  admin: ["member", "agency", "admin"],
  owner: ["member", "agency", "admin", "owner"],
};

// Editing another member's key can disable it (scopes []), so it needs at least
// that member's rank.
function canManageKeysOf(actor: OrgRole, creator: OrgRole): boolean {
  return ROLE_RANK[actor] >= ROLE_RANK[creator];
}

function actorStillHasRole(input: {
  actorUserId: string;
  orgId: string;
  role: OrgRole;
}): SQL {
  return sql`exists (select 1 from ${orgMembers}
    where ${orgMembers.orgId} = ${input.orgId}
      and ${orgMembers.userId} = ${input.actorUserId}
      and ${orgMembers.role} = ${input.role})`;
}

function creatorStillManageable(input: {
  actorRole: OrgRole;
  actorUserId: string;
  createdByUserId: string | null;
  orgId: string;
}): SQL {
  if (
    input.actorRole === "owner" ||
    !input.createdByUserId ||
    input.createdByUserId === input.actorUserId
  ) {
    return sql`1`;
  }
  const allowed = ROLES_AT_OR_BELOW[input.actorRole];
  return sql`not exists (select 1 from ${orgMembers}
    where ${orgMembers.orgId} = ${input.orgId}
      and ${orgMembers.userId} = ${input.createdByUserId}
      and ${orgMembers.role} not in (${sql.join(
        allowed.map((role) => sql`${role}`),
        sql`, `,
      )}))`;
}

function withDisplay<T extends { environment: string; keyId: string }>(
  row: T,
): T & { display: string | null } {
  return {
    ...row,
    display: isApiKeyEnvironment(row.environment)
      ? formatApiKeyDisplay(row.environment, row.keyId)
      : null,
  };
}

function normalizeKeyName(value: unknown): string | null {
  if (typeof value !== "string" || /[\u0000-\u001f\u007f]/.test(value)) {
    return null;
  }

  const name = value.trim();
  return name.length > 0 && name.length <= 80 ? name : null;
}

const RFC3339_TIMESTAMP =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(Z|([+-])(\d{2}):(\d{2}))$/i;

function parseStrictExpiryTimestamp(value: string): Date | null {
  const match = RFC3339_TIMESTAMP.exec(value);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  if (
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > 31 ||
    hour > 23 ||
    minute > 59 ||
    second > 59
  ) {
    return null;
  }
  const calendar = new Date(Date.UTC(year, month - 1, day));
  if (
    calendar.getUTCFullYear() !== year ||
    calendar.getUTCMonth() !== month - 1 ||
    calendar.getUTCDate() !== day
  ) {
    return null;
  }
  if (match[9]) {
    const tzHour = Number(match[10]);
    const tzMinute = Number(match[11]);
    if (tzHour > 23 || tzMinute > 59) return null;
  }
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

const MAX_SCOPES_INPUT = 200;

// Absent means no expiry. A supplied expiry must be a future instant, given as
// a Date or an RFC 3339 timestamp with explicit timezone offset.
function normalizeExpiresAt(value: unknown, now: Date): Date | null {
  if (value === undefined || value === null) {
    return null;
  }

  if (typeof value === "string" && /[\u0000-\u001f\u007f]/.test(value)) {
    throw new ApiKeyError("INVALID_EXPIRY");
  }

  const expiresAt =
    value instanceof Date
      ? value
      : typeof value === "string"
        ? parseStrictExpiryTimestamp(value.trim())
        : null;

  if (!expiresAt || Number.isNaN(expiresAt.getTime()) || expiresAt.getTime() <= now.getTime()) {
    throw new ApiKeyError("INVALID_EXPIRY");
  }

  return expiresAt;
}

function normalizeScopes(
  value: unknown,
  role: OrgRole,
): OrgPermission[] | null {
  if (value === undefined || value === null) {
    return null;
  }

  if (!Array.isArray(value) || value.length > MAX_SCOPES_INPUT) {
    throw new ApiKeyError("INVALID_SCOPES");
  }

  const scopes: OrgPermission[] = [];
  const seen = new Set<OrgPermission>();

  for (const entry of value) {
    if (typeof entry !== "string" || !can(role, entry as OrgPermission)) {
      throw new ApiKeyError("INVALID_SCOPES");
    }

    const permission = entry as OrgPermission;
    if (!seen.has(permission)) {
      seen.add(permission);
      scopes.push(permission);
    }
  }

  return scopes;
}

function sameScopes(
  current: string[] | null,
  next: OrgPermission[] | null,
): boolean {
  if (current === null || next === null) {
    return current === next;
  }

  return (
    current.length === next.length &&
    next.every((scope) => current.includes(scope))
  );
}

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

function assertApiKeyRole(
  membership: { role: string } | undefined,
  permission: OrgPermission,
): OrgRole {
  if (!membership || !isOrgRole(membership.role)) {
    throw new ApiKeyError("MEMBERSHIP_REQUIRED");
  }

  requirePermission(membership.role, permission);
  return membership.role;
}

async function requireApiKeyRole(input: {
  actorUserId: string;
  orgId: string;
  permission: OrgPermission;
}): Promise<OrgRole> {
  const [membership] = await membershipQuery(input);
  return assertApiKeyRole(membership, input.permission);
}

export async function createApiKey(input: {
  actorUserId: string;
  callingKey?: CallingApiKey;
  environment: unknown;
  expiresAt?: unknown;
  invalidInput?: boolean;
  name: unknown;
  orgId: string;
  scopes?: unknown;
}) {
  for (let attempt = 1; ; attempt++) {
    const actorRole = await requireApiKeyRole({
      actorUserId: input.actorUserId,
      orgId: input.orgId,
      permission: "apiKeys.create",
    });

    if (input.invalidInput) {
      throw new ApiKeyError("INVALID_INPUT");
    }

    const name = normalizeKeyName(input.name);
    const environment = input.environment;

    if (!name) {
      throw new ApiKeyError("INVALID_NAME");
    }

    if (!isApiKeyEnvironment(environment)) {
      throw new ApiKeyError("INVALID_ENVIRONMENT");
    }

    // A test key cannot mint a live key (or the reverse).
    if (input.callingKey && input.callingKey.environment !== environment) {
      throw new ApiKeyError("INVALID_ENVIRONMENT");
    }

    const now = new Date();
    const expiresAt = normalizeExpiresAt(input.expiresAt, now);
    if (input.callingKey?.apiKeyId) {
      // Otherwise a key lent for a day could make itself a permanent one.
      const [caller] = await db
        .select({ expiresAt: apiKeys.expiresAt })
        .from(apiKeys)
        .where(eq(apiKeys.id, input.callingKey.apiKeyId))
        .limit(1);
      if (caller?.expiresAt && (!expiresAt || expiresAt > caller.expiresAt)) {
        throw new ApiKeyError("EXPIRES_AFTER_CALLING_KEY");
      }
    }
    const scopes = boundByCallingKey(
      normalizeScopes(input.scopes, actorRole),
      input.callingKey,
    );
    const generated = generateApiKey(environment);

    const id = crypto.randomUUID();
    const actorGuard = actorStillHasRole({
      actorUserId: input.actorUserId,
      orgId: input.orgId,
      role: actorRole,
    });
    const encodedScopes = scopes === null ? null : JSON.stringify(scopes);
    // The key and its "created" audit row commit together only while the actor
    // still holds the exact role validated above.
    const [, , created] = await db.batch([
      db.run(sql`
        insert into ${apiKeys}
          (id, org_id, name, key_id, key_hash, environment, scopes,
           created_by_user_id, expires_at, created_at)
        select ${id}, ${input.orgId}, ${name}, ${generated.keyId},
          ${generated.keyHash}, ${environment}, ${encodedScopes},
          ${input.actorUserId}, ${expiresAt ? expiresAt.getTime() : null},
          ${now.getTime()}
        where ${actorGuard}
      `),
      apiKeyAuditStatement(
        apiKeyAuditRow({
          action: "created",
          actorUserId: input.actorUserId,
          apiKeyId: id,
          callingKey: input.callingKey,
          key: {
            environment,
            expiresAt,
            keyId: generated.keyId,
            name,
            orgId: input.orgId,
            scopes,
          },
        }),
        actorGuard,
      ),
      db
        .select({ id: apiKeys.id })
        .from(apiKeys)
        .where(eq(apiKeys.id, id))
        .limit(1),
    ]);

    if (created[0]) {
      return {
        ...generated,
        environment,
        expiresAt,
        id,
        name,
        scopes,
      };
    }

    if (attempt >= OPTIMISTIC_ATTEMPTS) {
      await requireApiKeyRole({
        actorUserId: input.actorUserId,
        orgId: input.orgId,
        permission: "apiKeys.create",
      });
      throw new AuthorizationError("apiKeys.create");
    }
  }
}

export async function listApiKeys(input: {
  actorUserId: string;
  orgId: string;
}) {
  const [[membership], rows] = await db.batch([
    membershipQuery(input),
    db
      .select({
        createdAt: apiKeys.createdAt,
        environment: apiKeys.environment,
        expiresAt: apiKeys.expiresAt,
        id: apiKeys.id,
        keyId: apiKeys.keyId,
        lastUsedAt: apiKeys.lastUsedAt,
        name: apiKeys.name,
        revokedAt: apiKeys.revokedAt,
        scopes: apiKeys.scopes,
      })
      .from(apiKeys)
      .where(and(eq(apiKeys.orgId, input.orgId), isNull(apiKeys.deletedAt)))
      .orderBy(desc(apiKeys.createdAt), desc(apiKeys.id)),
  ]);
  assertApiKeyRole(membership, "apiKeys.read");
  return rows.map(withDisplay);
}

export async function getApiKey(input: {
  actorUserId: string;
  apiKeyId: string;
  orgId: string;
}) {
  if (!UUID_PATTERN.test(input.apiKeyId)) {
    await requireApiKeyRole({
      actorUserId: input.actorUserId,
      orgId: input.orgId,
      permission: "apiKeys.read",
    });
    throw new ApiKeyError("KEY_NOT_FOUND");
  }

  const [[membership], [key]] = await db.batch([
    membershipQuery(input),
    db
      .select({
        createdAt: apiKeys.createdAt,
        environment: apiKeys.environment,
        expiresAt: apiKeys.expiresAt,
        id: apiKeys.id,
        keyId: apiKeys.keyId,
        lastUsedAt: apiKeys.lastUsedAt,
        name: apiKeys.name,
        revokedAt: apiKeys.revokedAt,
        scopes: apiKeys.scopes,
      })
      .from(apiKeys)
      .where(
        and(
          eq(apiKeys.id, input.apiKeyId),
          eq(apiKeys.orgId, input.orgId),
          isNull(apiKeys.deletedAt),
        ),
      )
      .limit(1),
  ]);
  assertApiKeyRole(membership, "apiKeys.read");

  if (!key) {
    throw new ApiKeyError("KEY_NOT_FOUND");
  }

  return withDisplay(key);
}

export async function listApiKeyAuditEvents(input: {
  actorUserId: string;
  limit?: number;
  orgId: string;
}) {
  const limit =
    typeof input.limit === "number" && Number.isSafeInteger(input.limit)
      ? Math.min(Math.max(input.limit, 1), 200)
      : 100;

  const [[membership], rows] = await db.batch([
    membershipQuery(input),
    db
      .select({
        action: apiKeyAuditEvents.action,
        actorEmail: users.email,
        actorName: users.name,
        apiKeyId: apiKeyAuditEvents.apiKeyId,
        createdAt: apiKeyAuditEvents.createdAt,
        details: apiKeyAuditEvents.details,
        environment: apiKeyAuditEvents.environment,
        expiresAt: apiKeyAuditEvents.expiresAt,
        id: apiKeyAuditEvents.id,
        keyName: apiKeyAuditEvents.keyName,
        keyPublicId: apiKeyAuditEvents.keyPublicId,
        scopes: apiKeyAuditEvents.scopes,
        viaApiKeyId: apiKeyAuditEvents.viaApiKeyId,
      })
      .from(apiKeyAuditEvents)
      .leftJoin(users, eq(users.id, apiKeyAuditEvents.actorUserId))
      .where(eq(apiKeyAuditEvents.orgId, input.orgId))
      // Timestamps are millisecond epochs on D1, so same-millisecond events tie;
      // rowid keeps them in insertion order.
      .orderBy(desc(apiKeyAuditEvents.createdAt), desc(sql`${apiKeyAuditEvents}.rowid`))
      .limit(limit),
  ]);
  assertApiKeyRole(membership, "apiKeys.read");
  return rows;
}

export async function updateApiKey(input: {
  actorUserId: string;
  apiKeyId: string;
  callingKey?: CallingApiKey;
  invalidInput?: boolean;
  name?: unknown;
  orgId: string;
  scopes?: unknown;
}) {
  for (let attempt = 1; ; attempt++) {
    const result = await tryUpdateApiKey(input);
    if (result) return result;
    if (attempt >= OPTIMISTIC_ATTEMPTS) throw new ApiKeyError("KEY_NOT_FOUND");
  }
}

/** One optimistic attempt; null means a concurrent change won and we must re-read. */
async function tryUpdateApiKey(input: Parameters<typeof updateApiKey>[0]) {
  if (input.invalidInput || !UUID_PATTERN.test(input.apiKeyId)) {
    await requireApiKeyRole({
      actorUserId: input.actorUserId,
      orgId: input.orgId,
      permission: "apiKeys.update",
    });
    throw new ApiKeyError(input.invalidInput ? "INVALID_INPUT" : "KEY_NOT_FOUND");
  }

  const [[membership], [key]] = await db.batch([
    membershipQuery(input),
    db
      .select({
        createdByUserId: apiKeys.createdByUserId,
        creatorRole: orgMembers.role,
        environment: apiKeys.environment,
        expiresAt: apiKeys.expiresAt,
        keyId: apiKeys.keyId,
        name: apiKeys.name,
        orgId: apiKeys.orgId,
        scopes: apiKeys.scopes,
      })
      .from(apiKeys)
      .leftJoin(
        orgMembers,
        and(
          eq(orgMembers.orgId, apiKeys.orgId),
          eq(orgMembers.userId, apiKeys.createdByUserId),
        ),
      )
      .where(
        and(
          eq(apiKeys.id, input.apiKeyId),
          eq(apiKeys.orgId, input.orgId),
          isNull(apiKeys.deletedAt),
        ),
      )
      .limit(1),
  ]);
  const actorRole = assertApiKeyRole(membership, "apiKeys.update");

  if (!key) {
    throw new ApiKeyError("KEY_NOT_FOUND");
  }

  const patch: { name?: string; scopes?: OrgPermission[] | null } = {};

  if (input.name !== undefined) {
    const name = normalizeKeyName(input.name);

    if (!name) {
      throw new ApiKeyError("INVALID_NAME");
    }

    patch.name = name;
  }

  if (input.callingKey && input.callingKey.environment !== key.environment) {
    throw new ApiKeyError("KEY_NOT_FOUND");
  }

  if (
    input.scopes === undefined &&
    key.createdByUserId !== input.actorUserId &&
    isOrgRole(key.creatorRole) &&
    !canManageKeysOf(actorRole, key.creatorRole)
  ) {
    throw new AuthorizationError("apiKeys.update");
  }

  if (input.scopes !== undefined) {
    const scopes = boundByCallingKey(
      normalizeScopes(input.scopes, actorRole),
      input.callingKey,
    );
    // A key runs with its creator's role, so an editor may only rescope keys
    // of members they outrank or match, and only within their own role.
    if (
      key.createdByUserId &&
      key.createdByUserId !== input.actorUserId &&
      key.creatorRole &&
      isOrgRole(key.creatorRole)
    ) {
      const creatorRole = key.creatorRole;
      if (
        !canManageKeysOf(actorRole, creatorRole) ||
        !effectivePermissions(creatorRole, scopes).every((permission) =>
          can(actorRole, permission),
        )
      ) {
        throw new ApiKeyError("INVALID_SCOPES");
      }
    }
    patch.scopes = scopes;
  }

  if (Object.keys(patch).length === 0) {
    throw new ApiKeyError("INVALID_NAME");
  }

  const changes: NonNullable<ApiKeyAuditDetails["changes"]> = {};

  if (patch.name !== undefined && patch.name !== key.name) {
    changes.name = { from: key.name, to: patch.name };
  }

  if (patch.scopes !== undefined && !sameScopes(key.scopes, patch.scopes)) {
    changes.scopes = { from: key.scopes, to: patch.scopes };
  }

  // Both statements are guarded on the state and role authorization read above:
  // if another writer changed the key or membership in between, neither applies
  // and the caller retries.
  const unchanged = sql`${keyUnchanged(input.apiKeyId, key)}
    and ${actorStillHasRole({
      actorUserId: input.actorUserId,
      orgId: input.orgId,
      role: actorRole,
    })}
    and ${creatorStillManageable({
      actorRole,
      actorUserId: input.actorUserId,
      createdByUserId: key.createdByUserId,
      orgId: key.orgId,
    })}`;
  const update = db
    .update(apiKeys)
    .set(patch)
    .where(
      and(
        eq(apiKeys.id, input.apiKeyId),
        eq(apiKeys.orgId, input.orgId),
        isNull(apiKeys.deletedAt),
        unchanged,
      ),
    )
    .returning({
      createdAt: apiKeys.createdAt,
      environment: apiKeys.environment,
      expiresAt: apiKeys.expiresAt,
      id: apiKeys.id,
      keyId: apiKeys.keyId,
      lastUsedAt: apiKeys.lastUsedAt,
      name: apiKeys.name,
      revokedAt: apiKeys.revokedAt,
      scopes: apiKeys.scopes,
    });

  let updated;
  if (Object.keys(changes).length > 0) {
    const audit = apiKeyAuditStatement(
      apiKeyAuditRow({
        action: "updated",
        actorUserId: input.actorUserId,
        apiKeyId: input.apiKeyId,
        callingKey: input.callingKey,
        details: { changes },
        key: {
          environment: key.environment,
          expiresAt: key.expiresAt,
          keyId: key.keyId,
          name: patch.name ?? key.name,
          orgId: key.orgId,
          scopes: patch.scopes !== undefined ? patch.scopes : key.scopes,
        },
      }),
      unchanged,
    );
    [, [updated]] = await db.batch([audit, update]);
  } else {
    [updated] = await update;
  }

  return updated ? withDisplay(updated) : null;
}

export async function revokeApiKey(input: {
  actorUserId: string;
  apiKeyId: string;
  callingKey?: CallingApiKey;
  orgId?: string;
}) {
  for (let attempt = 1; ; attempt++) {
    if (await tryRevokeApiKey(input)) return;
    if (attempt >= OPTIMISTIC_ATTEMPTS) {
      throw new AuthorizationError("apiKeys.revoke");
    }
  }
}

async function tryRevokeApiKey(
  input: Parameters<typeof revokeApiKey>[0],
): Promise<boolean> {
  if (!UUID_PATTERN.test(input.apiKeyId)) {
    if (input.orgId) {
      await requireApiKeyRole({
        actorUserId: input.actorUserId,
        orgId: input.orgId,
        permission: "apiKeys.revoke",
      });
    }
    throw new ApiKeyError("KEY_NOT_FOUND");
  }

  const keyQuery = db
    .select({
      createdByUserId: apiKeys.createdByUserId,
      creatorRole: orgMembers.role,
      environment: apiKeys.environment,
      expiresAt: apiKeys.expiresAt,
      keyId: apiKeys.keyId,
      name: apiKeys.name,
      orgId: apiKeys.orgId,
      scopes: apiKeys.scopes,
    })
    .from(apiKeys)
    .leftJoin(
      orgMembers,
      and(
        eq(orgMembers.orgId, apiKeys.orgId),
        eq(orgMembers.userId, apiKeys.createdByUserId),
      ),
    )
    .where(
      and(
        eq(apiKeys.id, input.apiKeyId),
        ...(input.orgId ? [eq(apiKeys.orgId, input.orgId)] : []),
        isNull(apiKeys.deletedAt),
      ),
    )
    .limit(1);

  let actorRole: OrgRole | null = null;
  let key;
  if (input.orgId) {
    const [[membership], [row]] = await db.batch([
      membershipQuery({ actorUserId: input.actorUserId, orgId: input.orgId }),
      keyQuery,
    ]);
    actorRole = assertApiKeyRole(membership, "apiKeys.revoke");
    key = row;
  } else {
    [key] = await keyQuery;
  }

  if (!key) {
    throw new ApiKeyError("KEY_NOT_FOUND");
  }

  if (input.callingKey && input.callingKey.environment !== key.environment) {
    throw new ApiKeyError("KEY_NOT_FOUND");
  }

  if (!actorRole) {
    actorRole = await requireApiKeyRole({
      actorUserId: input.actorUserId,
      orgId: key.orgId,
      permission: "apiKeys.revoke",
    });
  }

  if (
    key.createdByUserId &&
    key.createdByUserId !== input.actorUserId &&
    key.creatorRole &&
    isOrgRole(key.creatorRole) &&
    !canManageKeysOf(actorRole, key.creatorRole)
  ) {
    throw new AuthorizationError("apiKeys.revoke");
  }

  // Re-revoking an already revoked key is a no-op and is not logged: the audit
  // row and the update are both guarded on the key still being live and the
  // actor still holding the validated role/rank.
  const actorGuard = actorStillHasRole({
    actorUserId: input.actorUserId,
    orgId: key.orgId,
    role: actorRole,
  });
  const creatorGuard = creatorStillManageable({
    actorRole,
    actorUserId: input.actorUserId,
    createdByUserId: key.createdByUserId,
    orgId: key.orgId,
  });
  const live = sql`exists (select 1 from ${apiKeys}
    where ${eq(apiKeys.id, input.apiKeyId)}
      and ${apiKeys.orgId} = ${key.orgId}
      and ${apiKeys.revokedAt} is null
      and ${apiKeys.deletedAt} is null)
    and ${actorGuard}
    and ${creatorGuard}`;
  const [, , [postMembership], postCreator] = await db.batch([
    apiKeyAuditStatement(
      apiKeyAuditRow({
        action: "revoked",
        actorUserId: input.actorUserId,
        apiKeyId: input.apiKeyId,
        callingKey: input.callingKey,
        key,
      }),
      live,
    ),
    db
      .update(apiKeys)
      .set({ revokedAt: new Date() })
      .where(
        and(
          eq(apiKeys.id, input.apiKeyId),
          eq(apiKeys.orgId, key.orgId),
          isNull(apiKeys.revokedAt),
          isNull(apiKeys.deletedAt),
          actorGuard,
          creatorGuard,
        ),
      ),
    membershipQuery({ actorUserId: input.actorUserId, orgId: key.orgId }),
    key.createdByUserId && key.createdByUserId !== input.actorUserId
      ? membershipQuery({ actorUserId: key.createdByUserId, orgId: key.orgId })
      : db.select({ role: orgMembers.role }).from(orgMembers).where(sql`0`).limit(1),
  ]);
  const currentActorRole = assertApiKeyRole(postMembership, "apiKeys.revoke");
  const currentCreatorRole = postCreator[0]?.role;
  if (
    currentCreatorRole &&
    isOrgRole(currentCreatorRole) &&
    !canManageKeysOf(currentActorRole, currentCreatorRole)
  ) {
    throw new AuthorizationError("apiKeys.revoke");
  }
  return currentActorRole === actorRole;
}

export async function deleteApiKey(input: {
  actorUserId: string;
  apiKeyId: string;
  orgId: string;
}) {
  for (let attempt = 1; ; attempt++) {
    if (await tryDeleteApiKey(input)) return;
    if (attempt >= OPTIMISTIC_ATTEMPTS) throw new ApiKeyError("KEY_NOT_FOUND");
  }
}

async function tryDeleteApiKey(input: Parameters<typeof deleteApiKey>[0]) {
  if (!UUID_PATTERN.test(input.apiKeyId)) {
    await requireApiKeyRole({
      actorUserId: input.actorUserId,
      orgId: input.orgId,
      permission: "apiKeys.revoke",
    });
    throw new ApiKeyError("KEY_NOT_FOUND");
  }

  // A broadcast that is still scheduled, running or paused depends on this key's
  // check. Once the reference clears it would fall back to its creator's
  // membership, so cancel those broadcasts before the key can be deleted.
  const pendingStatuses = ["scheduled", "running", "paused"] as const;
  const [[membership], [key], pending] = await db.batch([
    membershipQuery(input),
    db
      .select({
        createdByUserId: apiKeys.createdByUserId,
        creatorRole: orgMembers.role,
        environment: apiKeys.environment,
        expiresAt: apiKeys.expiresAt,
        keyId: apiKeys.keyId,
        name: apiKeys.name,
        orgId: apiKeys.orgId,
        revokedAt: apiKeys.revokedAt,
        scopes: apiKeys.scopes,
      })
      .from(apiKeys)
      .leftJoin(
        orgMembers,
        and(
          eq(orgMembers.orgId, apiKeys.orgId),
          eq(orgMembers.userId, apiKeys.createdByUserId),
        ),
      )
      .where(
        and(
          eq(apiKeys.id, input.apiKeyId),
          eq(apiKeys.orgId, input.orgId),
          isNull(apiKeys.deletedAt),
        ),
      )
      .limit(1),
    db
      .select({ id: broadcasts.id })
      .from(broadcasts)
      .where(
        and(
          eq(broadcasts.apiKeyId, input.apiKeyId),
          inArray(broadcasts.status, [...pendingStatuses]),
        ),
      )
      .limit(1),
  ]);
  const actorRole = assertApiKeyRole(membership, "apiKeys.revoke");

  if (!key) {
    throw new ApiKeyError("KEY_NOT_FOUND");
  }

  if (
    key.createdByUserId &&
    key.createdByUserId !== input.actorUserId &&
    key.creatorRole &&
    isOrgRole(key.creatorRole) &&
    !canManageKeysOf(actorRole, key.creatorRole)
  ) {
    throw new AuthorizationError("apiKeys.revoke");
  }

  if (!key.revokedAt) {
    throw new ApiKeyError("KEY_NOT_REVOKED");
  }

  if (pending.length > 0) {
    throw new ApiKeyError("KEY_IN_USE");
  }

  // Guard both statements on the state and role authorization just checked, so
  // a broadcast scheduled or membership revoked in between blocks the delete.
  const deletable = sql`exists (select 1 from ${apiKeys}
      where ${eq(apiKeys.id, input.apiKeyId)}
        and ${apiKeys.orgId} = ${input.orgId}
        and ${apiKeys.deletedAt} is null
        and ${apiKeys.revokedAt} is not null)
    and not exists (select 1 from ${broadcasts}
      where ${eq(broadcasts.apiKeyId, input.apiKeyId)}
        and ${inArray(broadcasts.status, [...pendingStatuses])})
    and ${actorStillHasRole({
      actorUserId: input.actorUserId,
      orgId: input.orgId,
      role: actorRole,
    })}
    and ${creatorStillManageable({
      actorRole,
      actorUserId: input.actorUserId,
      createdByUserId: key.createdByUserId,
      orgId: key.orgId,
    })}`;

  // Hard delete. Broadcasts and request logs keep their rows with the key
  // reference cleared; the audit event keeps the key's identity.
  const [, deleted] = await db.batch([
    apiKeyAuditStatement(
      apiKeyAuditRow({
        action: "deleted",
        actorUserId: input.actorUserId,
        apiKeyId: input.apiKeyId,
        key,
      }),
      deletable,
    ),
    db
      .delete(apiKeys)
      .where(and(eq(apiKeys.id, input.apiKeyId), eq(apiKeys.orgId, input.orgId), deletable))
      .returning({ id: apiKeys.id }),
  ]);

  return deleted.length === 1;
}
