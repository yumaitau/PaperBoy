import { and, asc, desc, eq, sql } from "drizzle-orm";
import { db } from "@/db";
import type { ApiKeyPrincipal } from "@/lib/api-key-auth";
import { orgs, requestLogs } from "@/db/schema";
import {
  isOrgRole,
  requirePermission,
} from "@/lib/authorization";
import { waitUntilBackground } from "@/lib/job-queue";
import { orgMembers } from "@/db/schema";

export class RequestLogError extends Error {
  constructor(
    readonly code: "LOG_NOT_FOUND" | "MEMBERSHIP_REQUIRED" | "VALIDATION_ERROR",
    readonly issues: { field: string; message: string }[] = [],
  ) {
    super(code);
    this.name = "RequestLogError";
  }
}

export type RequestLogRecord = {
  apiKeyId: string | null;
  createdAt: Date;
  durationMs: number;
  environment: string | null;
  id: string;
  method: string;
  orgId: string | null;
  path: string;
  status: number;
  userAgent: string | null;
};

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const logSelection = {
  apiKeyId: requestLogs.apiKeyId,
  createdAt: requestLogs.createdAt,
  durationMs: requestLogs.durationMs,
  environment: requestLogs.environment,
  id: requestLogs.id,
  method: requestLogs.method,
  orgId: requestLogs.orgId,
  path: requestLogs.path,
  status: requestLogs.status,
  userAgent: requestLogs.userAgent,
};

const SENSITIVE_QUERY_KEYS = new Set([
  "access_token",
  "api_key",
  "apikey",
  "auth",
  "authorization",
  "client_secret",
  "code",
  "id_token",
  "key",
  "password",
  "refresh_token",
  "secret",
  "session",
  "sig",
  "signature",
  "token",
]);

function stripControlChars(value: string): string {
  return value.replace(/[\u0000-\u001f\u007f]+/g, " ");
}

function boundedText(value: string, maxLength: number): string {
  let truncated = stripControlChars(value).toWellFormed().slice(0, maxLength);
  if (/[\ud800-\udbff]$/.test(truncated)) {
    truncated = truncated.slice(0, -1);
  }
  return truncated;
}

function sanitizedLogPath(rawUrl: string): string {
  const cleaned = stripControlChars(rawUrl);
  let url: URL;
  try {
    url = new URL(cleaned);
  } catch {
    try {
      url = new URL(cleaned, "http://paperboy.invalid");
    } catch {
      const withoutQuery = cleaned.split(/[?#]/, 1)[0] ?? "";
      return boundedText(withoutQuery || "/", 2048) || "/";
    }
  }
  let hasSensitive = false;
  for (const key of url.searchParams.keys()) {
    if (SENSITIVE_QUERY_KEYS.has(key.toLowerCase())) {
      hasSensitive = true;
      break;
    }
  }
  if (hasSensitive) {
    const redacted = new URLSearchParams();
    for (const [key, value] of url.searchParams.entries()) {
      redacted.append(
        key,
        SENSITIVE_QUERY_KEYS.has(key.toLowerCase()) ? "REDACTED" : value,
      );
    }
    const qs = redacted.toString();
    return boundedText(`${url.pathname}${qs ? `?${qs}` : ""}`, 2048) || "/";
  }
  return boundedText(`${url.pathname}${url.search}`, 2048) || "/";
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

function assertLogsRead(membership: { role: string } | undefined): void {
  if (!membership || !isOrgRole(membership.role)) {
    throw new RequestLogError("MEMBERSHIP_REQUIRED");
  }

  requirePermission(membership.role, "logs.read");
}

async function requireLogsRead(input: {
  actorUserId: string | null;
  orgId: string;
}): Promise<void> {
  if (!input.actorUserId) {
    throw new RequestLogError("MEMBERSHIP_REQUIRED");
  }

  const [membership] = await membershipQuery({
    actorUserId: input.actorUserId,
    orgId: input.orgId,
  });
  assertLogsRead(membership);
}

/**
 * Store one API request for the organisation's log. Requests without a valid key
 * belong to no organisation, so nobody could read them back, and storing them
 * would let anyone fill the database. They are not recorded.
 */
export async function recordApiLog(input: {
  apiKeyId?: string | null;
  durationMs: number;
  environment?: string | null;
  method: string;
  orgId?: string | null;
  path: string;
  status: number;
  userAgent?: string | null;
}): Promise<void> {
  if (!input.orgId) return;
  try {
    const method = input.method.toUpperCase();
    if (!["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"].includes(method)) {
      return;
    }

    await db.insert(requestLogs).values({
      apiKeyId: input.apiKeyId ?? null,
      durationMs: Number.isFinite(input.durationMs)
        ? Math.max(0, Math.min(Math.round(input.durationMs), 3600000))
        : 0,
      environment: input.environment ?? null,
      method,
      orgId: input.orgId,
      path: boundedText(input.path || "/", 2048) || "/",
      status: Number.isInteger(input.status) ? input.status : 0,
      userAgent: input.userAgent ? boundedText(input.userAgent, 256) : null,
    });
  } catch {
    return;
  }
}

const DAY_MS = 24 * 60 * 60 * 1000;
/** Rows removed per cron run, so clearing a backlog never holds up sending. */
const RETENTION_BATCH = 1_000;

/**
 * Days to keep request logs, or null to keep them forever. That is the default,
 * and also the answer to a setting that cannot be read as a whole number of
 * days: a typo must not delete anything.
 */
export function requestLogRetentionDays(
  environment: Readonly<Record<string, string | undefined>> = process.env,
): number | null {
  const raw = environment.PAPERBOY_REQUEST_LOG_RETENTION_DAYS;
  if (!raw) return null;
  const days = /^[1-9]\d{0,3}$/.test(raw) ? Number(raw) : null;
  if (days === null) {
    console.error(
      "PAPERBOY_REQUEST_LOG_RETENTION_DAYS must be 1-9999; keeping all request logs.",
    );
  }
  return days;
}

/** Delete one batch of request logs older than the retention setting. */
export async function deleteExpiredRequestLogs(input: {
  environment?: Readonly<Record<string, string | undefined>>;
  now?: Date;
} = {}): Promise<void> {
  const days = requestLogRetentionDays(input.environment);
  if (days === null) return;
  const cutoff = (input.now ?? new Date()).getTime() - days * DAY_MS;
  // Going through orgs lets the (org_id, created_at) index find old rows. CROSS
  // JOIN fixes that order; SQLite would otherwise scan every log each minute.
  await db.run(sql`
    delete from ${requestLogs} where id in (
      select log.id from ${orgs} as org
      cross join ${requestLogs} as log on log.org_id = org.id
      where log.created_at < ${cutoff}
      limit ${RETENTION_BATCH}
    )
  `);
}

type ApiLogDependencies = {
  authenticate: (request: Request) => Promise<ApiKeyPrincipal | null>;
};

export async function withApiLog<Dependencies extends ApiLogDependencies>(
  request: Request,
  dependencies: Dependencies,
  run: (scoped: Dependencies) => Promise<Response>,
): Promise<Response> {
  const startedAt = Date.now();
  let principal: ApiKeyPrincipal | null;
  try {
    principal = await dependencies.authenticate(request);
  } catch {
    console.error("PaperBoy could not check an API key.");
    await request.body?.cancel().catch(() => undefined);
    return Response.json(
      {
        error: {
          code: "internal_error",
          message: "The API key could not be checked. Try again.",
        },
      },
      {
        headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" },
        status: 500,
      },
    );
  }
  const scoped = {
    ...dependencies,
    authenticate: async () => principal,
  };

  let response: Response;
  try {
    response = await run(scoped);
  } catch (error) {
    await recordApiLog({
      apiKeyId: principal?.apiKeyId ?? null,
      durationMs: Date.now() - startedAt,
      environment: principal?.environment ?? null,
      method: request.method,
      orgId: principal?.orgId ?? null,
      path: sanitizedLogPath(request.url),
      status: 0,
      userAgent: request.headers.get("user-agent"),
    });
    throw error;
  }

  waitUntilBackground(
    recordApiLog({
      apiKeyId: principal?.apiKeyId ?? null,
      durationMs: Date.now() - startedAt,
      environment: principal?.environment ?? null,
      method: request.method,
      orgId: principal?.orgId ?? null,
      path: sanitizedLogPath(request.url),
      status: response.status,
      userAgent: request.headers.get("user-agent"),
    }).catch(() => undefined),
  );

  return response;
}

export async function listRequestLogs(input: {
  actorUserId: string | null;
  after?: string | null;
  before?: string | null;
  limit?: number;
  orgId: string;
}): Promise<RequestLogRecord[]> {
  if (!input.actorUserId) {
    throw new RequestLogError("MEMBERSHIP_REQUIRED");
  }
  const limit = Number.isSafeInteger(input.limit)
    ? Math.max(1, Math.min(input.limit as number, 100))
    : 25;

  if (input.after && input.before) {
    await requireLogsRead(input);
    throw new RequestLogError("VALIDATION_ERROR", [
      { field: "before", message: "Use either after or before, not both." },
    ]);
  }

  const cursorId = (input.after ?? input.before ?? null)?.toLowerCase();
  if (!cursorId) {
    const [[membership], rows] = await db.batch([
      membershipQuery({ actorUserId: input.actorUserId, orgId: input.orgId }),
      db
        .select(logSelection)
        .from(requestLogs)
        .where(eq(requestLogs.orgId, input.orgId))
        .orderBy(desc(requestLogs.createdAt), desc(requestLogs.id))
        .limit(limit),
    ]);
    assertLogsRead(membership);
    return rows;
  }

  if (!UUID_PATTERN.test(cursorId)) {
    await requireLogsRead(input);
    throw new RequestLogError("VALIDATION_ERROR", [
      { field: input.after ? "after" : "before", message: "Provide a valid log UUID." },
    ]);
  }

  const cursorCreatedAtSubquery = sql`(select ${requestLogs.createdAt} from ${requestLogs} where ${eq(requestLogs.id, cursorId)} and ${requestLogs.orgId} = ${input.orgId} limit 1)`;
  const cursorCondition = input.after
    ? sql`(${requestLogs.createdAt}, ${requestLogs.id}) < (${cursorCreatedAtSubquery}, ${cursorId})`
    : sql`(${requestLogs.createdAt}, ${requestLogs.id}) > (${cursorCreatedAtSubquery}, ${cursorId})`;

  const orderBy = input.before
    ? [asc(requestLogs.createdAt), asc(requestLogs.id)]
    : [desc(requestLogs.createdAt), desc(requestLogs.id)];

  const [[membership], [cursor], rows] = await db.batch([
    membershipQuery({ actorUserId: input.actorUserId, orgId: input.orgId }),
    db
      .select({ id: requestLogs.id })
      .from(requestLogs)
      .where(
        and(eq(requestLogs.id, cursorId), eq(requestLogs.orgId, input.orgId)),
      )
      .limit(1),
    db
      .select(logSelection)
      .from(requestLogs)
      .where(and(eq(requestLogs.orgId, input.orgId), cursorCondition))
      .orderBy(...orderBy)
      .limit(limit),
  ]);
  assertLogsRead(membership);

  if (!cursor) {
    throw new RequestLogError("LOG_NOT_FOUND");
  }

  return input.before ? rows.reverse() : rows;
}

export async function getRequestLog(input: {
  actorUserId: string | null;
  logId: string;
  orgId: string;
}): Promise<RequestLogRecord> {
  if (!input.actorUserId) {
    throw new RequestLogError("MEMBERSHIP_REQUIRED");
  }
  if (!UUID_PATTERN.test(input.logId)) {
    await requireLogsRead(input);
    throw new RequestLogError("LOG_NOT_FOUND");
  }

  const [[membership], [row]] = await db.batch([
    membershipQuery({ actorUserId: input.actorUserId, orgId: input.orgId }),
    db
      .select(logSelection)
      .from(requestLogs)
      .where(
        and(eq(requestLogs.id, input.logId), eq(requestLogs.orgId, input.orgId)),
      )
      .limit(1),
  ]);
  assertLogsRead(membership);

  if (!row) {
    throw new RequestLogError("LOG_NOT_FOUND");
  }

  return row;
}
