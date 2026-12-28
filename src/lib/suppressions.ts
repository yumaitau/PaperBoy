import { and, asc, desc, eq, inArray, lt, sql, type SQL } from "drizzle-orm";
import { db } from "@/db";
import { contacts, emailSuppressions, orgMembers } from "@/db/schema";
import {
  isOrgRole,
  requirePermission,
  rolesWithPermission,
  type OrgPermission,
  requireKeyScope,
  type KeyScopes,
} from "@/lib/authorization";
import { jsonChunks } from "@/lib/d1-bulk";
import {
  parseCreateSuppressionInput,
  parseSuppressionCsv,
  parseSuppressionListInput,
  parseUpdateSuppressionInput,
  SuppressionError,
  type SuppressionListInput,
  type SuppressionReason,
  type SuppressionRecord,
} from "@/lib/suppression-core";
import { isPostgresErrorCode } from "@/lib/postgres-errors";
import { containsInsensitive } from "@/lib/postgres-search";

const SUPPRESSION_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const suppressionSelection = {
  createdAt: emailSuppressions.createdAt,
  email: emailSuppressions.email,
  id: emailSuppressions.id,
  reason: emailSuppressions.reason,
  updatedAt: emailSuppressions.updatedAt,
};

export type SuppressionImportResult = {
  created: number;
  importedAt: Date;
  inputRows: number;
  unchanged: number;
  uniqueRows: number;
  updated: number;
};

function isUniqueViolation(error: unknown): boolean {
  return isPostgresErrorCode(error, "23505");
}

function assertSuppressionPermission(
  membership: { role: string } | undefined,
  permission: OrgPermission,
): void {
  if (!membership || !isOrgRole(membership.role)) {
    throw new SuppressionError("MEMBERSHIP_REQUIRED");
  }

  requirePermission(membership.role, permission);
}

async function requireOrganizationPermission(input: {
  actorUserId: string;
  orgId: string;
  permission: OrgPermission;
}): Promise<void> {
  const [membership] = await suppressionMembershipQuery(input);
  assertSuppressionPermission(membership, input.permission);
}

type BatchStatement = Parameters<typeof db.batch>[0][number];

/**
 * Statements that mark all of the organisation's contacts (both audience-scoped
 * and top-level) for `emails` unsubscribed. Run them in the same `db.batch` as
 * the suppression write so the suppression and the contact state commit together.
 */
function markContactsUnsubscribedStatements(
  orgId: string,
  emails: string[],
  now: Date,
  onlyIf?: SQL,
): BatchStatement[] {
  if (emails.length === 0) return [];
  const unique = [...new Set(emails)];
  return jsonChunks(unique).map((chunk) =>
    db
      .update(contacts)
      .set({
        unsubscribedAt: sql`coalesce(${contacts.unsubscribedAt}, ${now.getTime()})`,
        updatedAt: sql`case when ${contacts.unsubscribedAt} is null then ${now.getTime()} else ${contacts.updatedAt} end`,
      })
      .where(
        and(
          eq(contacts.orgId, orgId),
          inArray(contacts.email, sql`(select value from json_each(${chunk}))`),
          ...(onlyIf ? [onlyIf] : []),
        ),
      ),
  );
}

function reasonRank(reason: SuppressionReason): number {
  return reason === "complained"
    ? 3
    : reason === "bounced"
      ? 2
      : reason === "unsubscribed"
        ? 1
        : 0;
}

export async function listSuppressions(input: {
  actorUserId: string;
  filter?: {
    /** The ID of the last suppression already received. */
    after?: string | null;
    limit?: unknown;
    query?: unknown;
    reason?: unknown;
  };
  orgId: string;
}): Promise<SuppressionRecord[]> {
  let filter: SuppressionListInput;
  try {
    filter = parseSuppressionListInput(input.filter);
  } catch (error) {
    await requireOrganizationPermission({
      actorUserId: input.actorUserId,
      orgId: input.orgId,
      permission: "suppressions.read",
    });
    throw error;
  }
  const conditions = [eq(emailSuppressions.orgId, input.orgId)];

  if (filter.reason) {
    conditions.push(eq(emailSuppressions.reason, filter.reason));
  }

  if (filter.query) {
    conditions.push(
      containsInsensitive(emailSuppressions.email, filter.query),
    );
  }

  if (input.filter?.after) {
    const [[membership], [last]] = await db.batch([
      suppressionMembershipQuery(input),
      db
        .select({
          email: emailSuppressions.email,
          id: emailSuppressions.id,
          updatedAt: emailSuppressions.updatedAt,
        })
        .from(emailSuppressions)
        .where(
          and(
            eq(emailSuppressions.id, input.filter.after),
            eq(emailSuppressions.orgId, input.orgId),
          ),
        )
        .limit(1),
    ]);
    assertSuppressionPermission(membership, "suppressions.read");
    if (!last) {
      throw new SuppressionError("VALIDATION_ERROR", [
        { field: "after", message: "Use the ID of the last suppression you received." },
      ]);
    }
    conditions.push(
      sql`(${lt(emailSuppressions.updatedAt, last.updatedAt)} or (${eq(emailSuppressions.updatedAt, last.updatedAt)}
        and (${emailSuppressions.email}, ${emailSuppressions.id}) > (${last.email}, ${last.id})))`,
    );
  }

  const [[membership], rows] = await db.batch([
    suppressionMembershipQuery(input),
    db
      .select(suppressionSelection)
      .from(emailSuppressions)
      .where(and(...conditions))
      .orderBy(
        desc(emailSuppressions.updatedAt),
        asc(emailSuppressions.email),
        asc(emailSuppressions.id),
      )
      .limit(filter.limit),
  ]);
  assertSuppressionPermission(membership, "suppressions.read");
  return rows;
}

function suppressionMembershipQuery(input: {
  actorUserId: string;
  orgId: string;
}) {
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

function actorHasSuppressionPermission(
  input: { actorUserId: string; orgId: string },
  permission: OrgPermission,
) {
  return sql`exists (select 1 from ${orgMembers}
    where ${orgMembers.orgId} = ${input.orgId}
      and ${orgMembers.userId} = ${input.actorUserId}
      and ${inArray(orgMembers.role, rolesWithPermission(permission))})`;
}

export async function getSuppression(input: {
  actorUserId: string;
  orgId: string;
  suppressionId: string;
}): Promise<SuppressionRecord> {
  if (!SUPPRESSION_ID_PATTERN.test(input.suppressionId)) {
    await requireOrganizationPermission({
      actorUserId: input.actorUserId,
      orgId: input.orgId,
      permission: "suppressions.read",
    });
    throw new SuppressionError("SUPPRESSION_NOT_FOUND");
  }
  const [[membership], [row]] = await db.batch([
    suppressionMembershipQuery(input),
    db
      .select(suppressionSelection)
      .from(emailSuppressions)
      .where(
        and(
          eq(emailSuppressions.id, input.suppressionId),
          eq(emailSuppressions.orgId, input.orgId),
        ),
      )
      .limit(1),
  ]);
  assertSuppressionPermission(membership, "suppressions.read");

  if (!row) {
    throw new SuppressionError("SUPPRESSION_NOT_FOUND");
  }

  return row;
}

export async function createSuppression(input: {
  actorUserId: string;
  now?: Date;
  orgId: string;
  payload: unknown;
}): Promise<SuppressionRecord> {
  let definition: ReturnType<typeof parseCreateSuppressionInput>;
  try {
    definition = parseCreateSuppressionInput(input.payload);
  } catch (error) {
    await requireOrganizationPermission({
      actorUserId: input.actorUserId,
      orgId: input.orgId,
      permission: "suppressions.manage",
    });
    throw error;
  }
  const now = input.now ?? new Date();
  const actorCanManage = actorHasSuppressionPermission(
    input,
    "suppressions.manage",
  );

  try {
    // Membership check, suppression insert, and contact unsubscribe state commit together.
    const [[membership], inserted] = await db.batch([
      suppressionMembershipQuery(input),
      db
        .insert(emailSuppressions)
        .select(
          db
            .select({
              id: sql`${crypto.randomUUID()}`.as("id"),
              orgId: sql`${input.orgId}`.as("org_id"),
              email: sql`${definition.email}`.as("email"),
              reason: sql`${definition.reason}`.as("reason"),
              createdAt: sql`${now.getTime()}`.as("created_at"),
              updatedAt: sql`${now.getTime()}`.as("updated_at"),
            })
            .from(sql`(select 1)`)
            .where(actorCanManage),
        )
        .returning(suppressionSelection),
      ...(definition.reason === "unsubscribed"
        ? markContactsUnsubscribedStatements(
            input.orgId,
            [definition.email],
            now,
            actorCanManage,
          )
        : []),
    ]);
    assertSuppressionPermission(membership, "suppressions.manage");
    const [created] = inserted;

    if (!created) throw new SuppressionError("SUPPRESSION_NOT_FOUND");
    return created;
  } catch (error) {
    if (isUniqueViolation(error)) {
      throw new SuppressionError("SUPPRESSION_EXISTS");
    }
    throw error;
  }
}

const SUPPRESSION_UPDATE_ATTEMPTS = 5;

export async function updateSuppression(input: {
  actorUserId: string;
  keyScopes?: KeyScopes;
  now?: Date;
  orgId: string;
  payload: unknown;
  suppressionId: string;
}): Promise<SuppressionRecord> {
  if (!SUPPRESSION_ID_PATTERN.test(input.suppressionId)) {
    await requireOrganizationPermission({
      actorUserId: input.actorUserId,
      orgId: input.orgId,
      permission: "suppressions.manage",
    });
    throw new SuppressionError("SUPPRESSION_NOT_FOUND");
  }

  let changes: ReturnType<typeof parseUpdateSuppressionInput>;
  try {
    changes = parseUpdateSuppressionInput(input.payload);
  } catch (error) {
    await requireOrganizationPermission({
      actorUserId: input.actorUserId,
      orgId: input.orgId,
      permission: "suppressions.manage",
    });
    throw error;
  }

  const currentQuery = () =>
    db
      .select({
        email: emailSuppressions.email,
        reason: emailSuppressions.reason,
      })
      .from(emailSuppressions)
      .where(
        and(
          eq(emailSuppressions.id, input.suppressionId),
          eq(emailSuppressions.orgId, input.orgId),
        ),
      )
      .limit(1);

  const [[membership], [initial]] = await db.batch([
    suppressionMembershipQuery(input),
    currentQuery(),
  ]);
  if (!membership || !isOrgRole(membership.role)) {
    throw new SuppressionError("MEMBERSHIP_REQUIRED");
  }
  const role = membership.role;
  requirePermission(role, "suppressions.manage");
  const now = input.now ?? new Date();

  try {
    for (let attempt = 0; attempt < SUPPRESSION_UPDATE_ATTEMPTS; attempt += 1) {
      let activeRole = role;
      let current = initial;
      if (attempt > 0) {
        const [[retryMembership], [retryRow]] = await db.batch([
          suppressionMembershipQuery(input),
          currentQuery(),
        ]);
        if (!retryMembership || !isOrgRole(retryMembership.role)) {
          throw new SuppressionError("MEMBERSHIP_REQUIRED");
        }
        requirePermission(retryMembership.role, "suppressions.manage");
        activeRole = retryMembership.role;
        current = retryRow;
      }
      if (!current) throw new SuppressionError("SUPPRESSION_NOT_FOUND");
      const currentEmail = current.email;
      const changesEmail =
        changes.email !== undefined && current.email !== changes.email;
      // Moving a suppression to another address lifts it for the original
      // one, so it carries the same authority as deleting it.
      if (changesEmail) {
        requirePermission(activeRole, "suppressions.delete");
        requireKeyScope(input.keyScopes, "suppressions.delete");
      }
      const requiredPermission: OrgPermission = changesEmail
        ? "suppressions.delete"
        : "suppressions.manage";
      const actorCanUpdate = actorHasSuppressionPermission(
        input,
        requiredPermission,
      );
      const nextEmail = changes.email ?? current.email;
      const nextReason = changes.reason ?? current.reason;
      const shouldMarkUnsubscribed = nextReason === "unsubscribed";
      const [[writeMembership], updatedRows] = await db.batch([
        suppressionMembershipQuery(input),
        db
          .update(emailSuppressions)
          .set({ ...changes, updatedAt: now })
          .where(
            and(
              eq(emailSuppressions.id, input.suppressionId),
              eq(emailSuppressions.orgId, input.orgId),
              actorCanUpdate,
              // The permission and unsubscribe decisions above hold only for the row we saw.
              eq(emailSuppressions.email, currentEmail),
              eq(emailSuppressions.reason, current.reason),
            ),
          )
          .returning(suppressionSelection),
        ...(shouldMarkUnsubscribed
          ? [
              db
                .update(contacts)
                .set({
                  unsubscribedAt: sql`coalesce(${contacts.unsubscribedAt}, ${now.getTime()})`,
                  updatedAt: sql`case when ${contacts.unsubscribedAt} is null then ${now.getTime()} else ${contacts.updatedAt} end`,
                })
                .where(
                  and(
                    eq(contacts.orgId, input.orgId),
                    eq(contacts.email, nextEmail),
                    actorCanUpdate,
                    sql`exists (select 1 from ${emailSuppressions} where ${eq(emailSuppressions.id, input.suppressionId)} and ${emailSuppressions.orgId} = ${input.orgId} and ${emailSuppressions.email} = ${nextEmail} and ${emailSuppressions.reason} = 'unsubscribed')`,
                  ),
                ),
            ]
          : []),
      ]);
      assertSuppressionPermission(writeMembership, requiredPermission);
      const [updated] = updatedRows;

      if (updated) return updated;
    }
    throw new SuppressionError("SUPPRESSION_NOT_FOUND");
  } catch (error) {
    if (isUniqueViolation(error)) {
      throw new SuppressionError("SUPPRESSION_EXISTS");
    }
    throw error;
  }
}

export async function deleteSuppression(input: {
  actorUserId: string;
  orgId: string;
  suppressionId: string;
}): Promise<void> {
  if (!SUPPRESSION_ID_PATTERN.test(input.suppressionId)) {
    await requireOrganizationPermission({
      actorUserId: input.actorUserId,
      orgId: input.orgId,
      permission: "suppressions.delete",
    });
    throw new SuppressionError("SUPPRESSION_NOT_FOUND");
  }
  const [[membership], deleted] = await db.batch([
    suppressionMembershipQuery(input),
    db
      .delete(emailSuppressions)
      .where(
        and(
          eq(emailSuppressions.id, input.suppressionId),
          eq(emailSuppressions.orgId, input.orgId),
          actorHasSuppressionPermission(input, "suppressions.delete"),
        ),
      )
      .returning({ id: emailSuppressions.id }),
  ]);
  assertSuppressionPermission(membership, "suppressions.delete");

  if (deleted.length !== 1) {
    throw new SuppressionError("SUPPRESSION_NOT_FOUND");
  }
}

export async function importSuppressions(input: {
  actorUserId: string;
  csv: string;
  now?: Date;
  orgId: string;
}): Promise<SuppressionImportResult> {
  let parsed: ReturnType<typeof parseSuppressionCsv>;
  try {
    parsed = parseSuppressionCsv(input.csv);
  } catch (error) {
    await requireOrganizationPermission({
      actorUserId: input.actorUserId,
      orgId: input.orgId,
      permission: "suppressions.manage",
    });
    throw error;
  }
  const now = input.now ?? new Date();

  let existing: Array<{ email: string; reason: SuppressionReason }>;
  if (parsed.rows.length > 0) {
    const emailChunks = jsonChunks(parsed.rows.map((row) => row.email));
    const readBatch: BatchStatement[] = [
      suppressionMembershipQuery(input),
      ...emailChunks.map((chunk) =>
        db
          .select({ email: emailSuppressions.email, reason: emailSuppressions.reason })
          .from(emailSuppressions)
          .where(
            and(
              eq(emailSuppressions.orgId, input.orgId),
              inArray(
                emailSuppressions.email,
                sql`(select value from json_each(${chunk}))`,
              ),
            ),
          ),
      ),
    ];
    const readResults = await db.batch(
      readBatch as [BatchStatement, ...BatchStatement[]],
    );
    const [membership] = readResults[0] as Array<{ role: string }>;
    assertSuppressionPermission(membership, "suppressions.manage");
    existing = readResults
      .slice(1)
      .flatMap((rows) => rows as Array<{ email: string; reason: SuppressionReason }>);
  } else {
    await requireOrganizationPermission({
      actorUserId: input.actorUserId,
      orgId: input.orgId,
      permission: "suppressions.manage",
    });
    existing = [];
  }
  const existingByEmail = new Map(existing.map((row) => [row.email, row.reason]));
  const created = parsed.rows.filter((row) => !existingByEmail.has(row.email)).length;
  const updated = parsed.rows.filter((row) => {
    const current = existingByEmail.get(row.email);
    return current !== undefined && reasonRank(row.reason) > reasonRank(current);
  }).length;
  const actorCanManage = actorHasSuppressionPermission(
    input,
    "suppressions.manage",
  );

  const upserts = jsonChunks(
    parsed.rows.map((row) => ({
      e: row.email,
      i: crypto.randomUUID(),
      r: row.reason,
    })),
  ).map((chunk) =>
    db.run(sql`
      insert into ${emailSuppressions}
        (id, org_id, email, reason, created_at, updated_at)
      select json_extract(value, '$.i'), ${input.orgId},
             json_extract(value, '$.e'), json_extract(value, '$.r'),
             ${now.getTime()}, ${now.getTime()}
      from json_each(${chunk})
      where ${actorCanManage}
      on conflict (org_id, email) do update set
        reason = case
          when ${emailSuppressions.reason} = 'complained' or excluded.reason = 'complained' then 'complained'
          when ${emailSuppressions.reason} = 'bounced' or excluded.reason = 'bounced' then 'bounced'
          when ${emailSuppressions.reason} = 'unsubscribed' or excluded.reason = 'unsubscribed' then 'unsubscribed'
          else 'manual'
        end,
        updated_at = case
          when (${emailSuppressions.reason} = 'manual' and excluded.reason in ('unsubscribed', 'bounced', 'complained'))
            or (${emailSuppressions.reason} = 'unsubscribed' and excluded.reason in ('bounced', 'complained'))
            or (${emailSuppressions.reason} = 'bounced' and excluded.reason = 'complained')
          then ${now.getTime()}
          else ${emailSuppressions.updatedAt}
        end
    `),
  );
  const mutationStatements: BatchStatement[] = [
    ...upserts,
    ...markContactsUnsubscribedStatements(
      input.orgId,
      parsed.rows
        .filter((row) => row.reason === "unsubscribed")
        .map((row) => row.email),
      now,
      actorCanManage,
    ),
  ];
  if (mutationStatements.length > 0) {
    // One atomic batch: re-check actor permission together with every
    // suppression upsert and contact unsubscribe, or commit none.
    const writeBatch: BatchStatement[] = [
      suppressionMembershipQuery(input),
      ...mutationStatements,
    ];
    const writeResults = await db.batch(
      writeBatch as [BatchStatement, ...BatchStatement[]],
    );
    const [writeMembership] = writeResults[0] as Array<{ role: string }>;
    assertSuppressionPermission(writeMembership, "suppressions.manage");
  }

  return {
    created,
    importedAt: now,
    inputRows: parsed.inputRows,
    unchanged: parsed.rows.length - created - updated,
    uniqueRows: parsed.rows.length,
    updated,
  };
}
