import { and, eq, gt, gte, inArray, lt, or, sql, type SQL } from "drizzle-orm";
import { db } from "@/db";
import {
  orgMembers,
  orgs,
  sendRateLimitWindows,
} from "@/db/schema";
import type { ApiKeyEnvironment } from "@/lib/api-key-crypto";
import {
  isOrgRole,
  requirePermission,
  rolesWithPermission,
} from "@/lib/authorization";
import {
  configuredRateLimitDefaults,
  effectiveRateLimits,
  parseUpdateRateLimitInput,
  RateLimitConfigurationError,
  RateLimitError,
  RateLimitSettingsError,
  type RateLimitSettings,
} from "@/lib/rate-limit-core";

export type RateLimitReceipt = {
  acceptedCount: number;
  limit: number;
  remaining: number;
  resetAt: Date;
};

function settingsFromRow(
  row: {
    liveRateLimitPerMinute: number | null;
    testRateLimitPerMinute: number | null;
    updatedAt: Date;
  },
  defaults = configuredRateLimitDefaults(),
): RateLimitSettings {
  const effective = effectiveRateLimits({
    defaults,
    liveOverride: row.liveRateLimitPerMinute,
    testOverride: row.testRateLimitPerMinute,
  });
  return {
    defaultLiveLimitPerMinute: defaults.live,
    defaultTestLimitPerMinute: defaults.test,
    liveLimitPerMinute: effective.live,
    liveOverridePerMinute: row.liveRateLimitPerMinute,
    testLimitPerMinute: effective.test,
    testOverridePerMinute: row.testRateLimitPerMinute,
    updatedAt: row.updatedAt,
  };
}

export async function getRateLimitSettings(input: {
  actorUserId: string;
  orgId: string;
}): Promise<RateLimitSettings> {
  const [row] = await db
    .select({
      liveRateLimitPerMinute: orgs.liveRateLimitPerMinute,
      role: orgMembers.role,
      testRateLimitPerMinute: orgs.testRateLimitPerMinute,
      updatedAt: orgs.updatedAt,
    })
    .from(orgMembers)
    .innerJoin(orgs, eq(orgs.id, orgMembers.orgId))
    .where(
      and(
        eq(orgMembers.orgId, input.orgId),
        eq(orgMembers.userId, input.actorUserId),
      ),
    )
    .limit(1);
  if (!row || !isOrgRole(row.role)) {
    throw new RateLimitSettingsError("MEMBERSHIP_REQUIRED");
  }
  requirePermission(row.role, "rateLimits.read");
  return settingsFromRow(row);
}

export async function updateRateLimitSettings(input: {
  actorUserId: string;
  now?: Date;
  orgId: string;
  payload: unknown;
}): Promise<RateLimitSettings> {
  const [initial] = await db
    .select({
      liveRateLimitPerMinute: orgs.liveRateLimitPerMinute,
      role: orgMembers.role,
      testRateLimitPerMinute: orgs.testRateLimitPerMinute,
    })
    .from(orgMembers)
    .innerJoin(orgs, eq(orgs.id, orgMembers.orgId))
    .where(
      and(
        eq(orgMembers.orgId, input.orgId),
        eq(orgMembers.userId, input.actorUserId),
      ),
    )
    .limit(1);
  if (!initial || !isOrgRole(initial.role)) {
    throw new RateLimitSettingsError("MEMBERSHIP_REQUIRED");
  }
  requirePermission(initial.role, "rateLimits.manage");

  const changes = parseUpdateRateLimitInput(input.payload);
  const defaults = configuredRateLimitDefaults();
  const now = input.now ?? new Date();

  // D1 has no row locks. Read the current overrides, validate the merged
  // result, then write only if the actor still holds rateLimits.manage and the
  // overrides are still what we validated. A concurrent change makes the
  // guarded update miss, so re-read membership and overrides and retry.
  const actorCanManage = sql`exists (select 1 from ${orgMembers}
    where ${orgMembers.orgId} = ${input.orgId}
      and ${orgMembers.userId} = ${input.actorUserId}
      and ${inArray(orgMembers.role, rolesWithPermission("rateLimits.manage"))})`;
  const readMembershipAndOverrides = () =>
    db
      .select({
        liveRateLimitPerMinute: orgs.liveRateLimitPerMinute,
        role: orgMembers.role,
        testRateLimitPerMinute: orgs.testRateLimitPerMinute,
      })
      .from(orgMembers)
      .innerJoin(orgs, eq(orgs.id, orgMembers.orgId))
      .where(
        and(
          eq(orgMembers.orgId, input.orgId),
          eq(orgMembers.userId, input.actorUserId),
        ),
      )
      .limit(1);

  let organization: {
    liveRateLimitPerMinute: number | null;
    role: string;
    testRateLimitPerMinute: number | null;
  } | undefined = initial;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    if (attempt > 0) {
      [organization] = await readMembershipAndOverrides();
      if (!organization || !isOrgRole(organization.role)) {
        throw new RateLimitSettingsError("MEMBERSHIP_REQUIRED");
      }
      requirePermission(organization.role, "rateLimits.manage");
    }
    if (!organization) throw new RateLimitSettingsError("MEMBERSHIP_REQUIRED");

    const liveOverride =
      changes.liveLimitPerMinute === undefined
        ? organization.liveRateLimitPerMinute
        : changes.liveLimitPerMinute;
    const testOverride =
      changes.testLimitPerMinute === undefined
        ? organization.testRateLimitPerMinute
        : changes.testLimitPerMinute;
    const live = liveOverride ?? defaults.live;
    const test = testOverride ?? defaults.test;
    if (test <= live) {
      throw new RateLimitSettingsError("VALIDATION_ERROR", [
        {
          field: "test_limit_per_minute",
          message: "The effective test limit must be higher than the effective live limit.",
        },
      ]);
    }

    const [[currentMembership], [updated]] = await db.batch([
      db
        .select({ role: orgMembers.role })
        .from(orgMembers)
        .where(
          and(
            eq(orgMembers.orgId, input.orgId),
            eq(orgMembers.userId, input.actorUserId),
          ),
        )
        .limit(1),
      db
        .update(orgs)
        .set({
          liveRateLimitPerMinute: liveOverride,
          testRateLimitPerMinute: testOverride,
          updatedAt: now,
        })
        .where(
          and(
            eq(orgs.id, input.orgId),
            actorCanManage,
            sql`${orgs.liveRateLimitPerMinute} is ${organization.liveRateLimitPerMinute}`,
            sql`${orgs.testRateLimitPerMinute} is ${organization.testRateLimitPerMinute}`,
          ),
        )
        .returning({
          liveRateLimitPerMinute: orgs.liveRateLimitPerMinute,
          testRateLimitPerMinute: orgs.testRateLimitPerMinute,
          updatedAt: orgs.updatedAt,
        }),
    ]);
    if (!currentMembership || !isOrgRole(currentMembership.role)) {
      throw new RateLimitSettingsError("MEMBERSHIP_REQUIRED");
    }
    requirePermission(currentMembership.role, "rateLimits.manage");
    if (updated) return settingsFromRow(updated, defaults);
  }
  throw new Error("Rate-limit settings changed concurrently; retry the update.");
}

/**
 * The per-minute send window for one org environment. `hasRoom` is a SQL
 * predicate that holds while the current window can accept one more send;
 * `consume(onlyIf)` builds the counter upsert, applied only when `onlyIf`
 * holds. Put both in one `db.batch`: a message insert guarded by `hasRoom`
 * followed by `consume(<message exists>)` accepts a send and counts it
 * atomically, without row locks.
 */
export type SendRateLimitWindow = Awaited<ReturnType<typeof sendRateLimitWindow>>;

/**
 * Build a send rate-limit window from already-loaded organization override
 * values so hot paths (like `queueEmail`) can batch the `orgs` and
 * `send_rate_limit_windows` reads in one D1 round trip.
 */
/** The part of each minute's limit that broadcasts leave to an organisation's other mail. */
const KEPT_FROM_BROADCASTS = 0.2;

export function createSendRateLimitWindow(input: {
  /** A long broadcast would otherwise have its app's sign-in codes refused for minutes. */
  broadcast?: boolean;
  environment: ApiKeyEnvironment;
  now?: Date;
  orgId: string;
  organization: {
    liveRateLimitPerMinute: number | null;
    testRateLimitPerMinute: number | null;
  };
}) {
  const limits = effectiveRateLimits({
    liveOverride: input.organization.liveRateLimitPerMinute,
    testOverride: input.organization.testRateLimitPerMinute,
  });
  const whole = limits[input.environment];
  const limit = input.broadcast ? Math.max(1, whole - Math.ceil(whole * KEPT_FROM_BROADCASTS)) : whole;
  const now = input.now ?? new Date();
  if (Number.isNaN(now.getTime())) throw new RateLimitConfigurationError();
  const windowStartedAt = new Date(
    Math.floor(now.getTime() / 60_000) * 60_000,
  );
  const resetAt = new Date(windowStartedAt.getTime() + 60_000);
  const scope = and(
    eq(sendRateLimitWindows.orgId, input.orgId),
    eq(sendRateLimitWindows.environment, input.environment),
  );
  // A window is full when it is the current one at the limit, or a later one
  // (the caller's clock is behind the stored window), matching the upsert's
  // setWhere below.
  const full = or(
    gt(sendRateLimitWindows.windowStartedAt, windowStartedAt),
    and(
      eq(sendRateLimitWindows.windowStartedAt, windowStartedAt),
      gte(sendRateLimitWindows.acceptedCount, limit),
    ),
  );
  const error = () =>
    new RateLimitError(
      input.environment,
      limit,
      Math.max(1, Math.ceil((resetAt.getTime() - now.getTime()) / 1_000)),
    );

  return {
    consume: (onlyIf: SQL) =>
      db
        .insert(sendRateLimitWindows)
        .select(
          db
            .select({
              id: sql`${crypto.randomUUID()}`.as("id"),
              orgId: sql`${input.orgId}`.as("org_id"),
              environment: sql`${input.environment}`.as("environment"),
              windowStartedAt: sql`${windowStartedAt.getTime()}`.as("window_started_at"),
              acceptedCount: sql`1`.as("accepted_count"),
              updatedAt: sql`${now.getTime()}`.as("updated_at"),
            })
            .from(sql`(select 1)`)
            .where(onlyIf),
        )
        .onConflictDoUpdate({
          set: {
            acceptedCount: sql`case
              when ${sendRateLimitWindows.windowStartedAt} = ${windowStartedAt.getTime()}
                then ${sendRateLimitWindows.acceptedCount} + 1
              else 1
            end`,
            updatedAt: now,
            windowStartedAt,
          },
          setWhere: or(
            lt(sendRateLimitWindows.windowStartedAt, windowStartedAt),
            and(
              eq(sendRateLimitWindows.windowStartedAt, windowStartedAt),
              lt(sendRateLimitWindows.acceptedCount, limit),
            ),
          ),
          target: [
            sendRateLimitWindows.orgId,
            sendRateLimitWindows.environment,
          ],
        }),
    error,
    /** Holds while the stored window can accept one more send. */
    hasRoom: sql`not exists (select 1 from ${sendRateLimitWindows} where ${and(scope, full)})`,
    isRowFull(
      stored: { acceptedCount: number; windowStartedAt: Date } | undefined,
    ): boolean {
      if (!stored) return false;
      const storedMs = stored.windowStartedAt.getTime();
      const targetMs = windowStartedAt.getTime();
      return (
        storedMs > targetMs ||
        (storedMs === targetMs && stored.acceptedCount >= limit)
      );
    },
    limit,
    now,
    /** Throw RATE_LIMIT_EXCEEDED now if the stored window is already full. */
    async precheck(): Promise<void> {
      const [blocked] = await db
        .select({ id: sendRateLimitWindows.id })
        .from(sendRateLimitWindows)
        .where(and(scope, full))
        .limit(1);
      if (blocked) throw error();
    },
    resetAt,
    windowStartedAt,
  };
}

export async function sendRateLimitWindow(input: {
  environment: ApiKeyEnvironment;
  now?: Date;
  orgId: string;
}) {
  const [organization] = await db
    .select({
      liveRateLimitPerMinute: orgs.liveRateLimitPerMinute,
      testRateLimitPerMinute: orgs.testRateLimitPerMinute,
    })
    .from(orgs)
    .where(eq(orgs.id, input.orgId))
    .limit(1);
  if (!organization) throw new RateLimitConfigurationError();

  return createSendRateLimitWindow({ ...input, organization });
}

/**
 * Consume one send from the org environment's per-minute window on its own
 * (one conditional upsert, so concurrent callers cannot exceed the limit).
 * `queueEmail` instead batches the consume with the message insert.
 */
export async function consumeSendRateLimit(input: {
  environment: ApiKeyEnvironment;
  now?: Date;
  orgId: string;
}): Promise<RateLimitReceipt> {
  const window = await sendRateLimitWindow(input);
  const [counter] = await window
    .consume(sql`1 = 1`)
    .returning({ acceptedCount: sendRateLimitWindows.acceptedCount });
  if (!counter) throw window.error();
  return {
    acceptedCount: counter.acceptedCount,
    limit: window.limit,
    remaining: Math.max(0, window.limit - counter.acceptedCount),
    resetAt: window.resetAt,
  };
}
