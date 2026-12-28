import {
  and,
  asc,
  count,
  desc,
  eq,
  inArray,
  isNotNull,
  isNull,
  ne,
  notExists,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import { db } from "@/db";
import { audiences, contacts, emailSuppressions, orgMembers } from "@/db/schema";
import {
  AudienceError,
  CONTACT_PAGE_SIZE,
  MAX_CONTACT_LIST_LIMIT,
  parseContactCsv,
  parseCreateAudienceInput,
  parseCreateContactInput,
  parseUpdateAudienceInput,
  parseUpdateContactInput,
  type AudienceRecord,
  type ContactRecord,
} from "@/lib/audience-core";
import {
  isOrgRole,
  requirePermission,
  rolesWithPermission,
  type OrgPermission,
} from "@/lib/authorization";
import { safeConsoleSearchQuery } from "@/lib/console-flash";
import { jsonChunks } from "@/lib/d1-bulk";
import { suppressBeforeDeleting } from "@/lib/deleted-opt-outs";
import { byName } from "@/lib/name-order";
import { isPostgresErrorCode } from "@/lib/postgres-errors";
import { containsInsensitive } from "@/lib/postgres-search";

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const audienceSelection = {
  createdAt: audiences.createdAt,
  id: audiences.id,
  name: audiences.name,
  updatedAt: audiences.updatedAt,
};
const contactSelection = {
  audienceId: contacts.audienceId,
  createdAt: contacts.createdAt,
  email: contacts.email,
  id: contacts.id,
  name: contacts.name,
  unsubscribedAt: contacts.unsubscribedAt,
  updatedAt: contacts.updatedAt,
};

type BatchStatement = Parameters<typeof db.batch>[0][number];

export type ContactImportResult = {
  created: number;
  importedAt: Date;
  inputRows: number;
  unchanged: number;
  uniqueRows: number;
  updated: number;
};

export type AudienceRecipient = {
  email: string;
  id: string;
  name: string | null;
  position: number;
};

function isUniqueViolation(error: unknown): boolean {
  return isPostgresErrorCode(error, "23505");
}

function requireId(value: string, code: "AUDIENCE_NOT_FOUND" | "CONTACT_NOT_FOUND") {
  if (!UUID_PATTERN.test(value)) throw new AudienceError(code);
}

function audienceMembershipQuery(input: {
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

function assertAudiencePermission(
  membership: { role: string } | undefined,
  permission: OrgPermission,
): void {
  if (!membership || !isOrgRole(membership.role)) {
    throw new AudienceError("MEMBERSHIP_REQUIRED");
  }
  requirePermission(membership.role, permission);
}

async function requireOrganizationPermission(input: {
  actorUserId: string;
  orgId: string;
  permission: OrgPermission;
}): Promise<void> {
  const [membership] = await audienceMembershipQuery(input);
  assertAudiencePermission(membership, input.permission);
}

function actorHasAudiencePermission(
  input: { actorUserId: string; orgId: string },
  permission: OrgPermission,
) {
  return sql`exists (select 1 from ${orgMembers}
    where ${orgMembers.orgId} = ${input.orgId}
      and ${orgMembers.userId} = ${input.actorUserId}
      and ${inArray(orgMembers.role, rolesWithPermission(permission))})`;
}

function audienceExistsQuery(input: { audienceId: string; orgId: string }) {
  return db
    .select({ id: audiences.id })
    .from(audiences)
    .where(
      and(eq(audiences.id, input.audienceId), eq(audiences.orgId, input.orgId)),
    )
    .limit(1);
}

function audienceCountsQuery(audienceId: string) {
  return db
    .select({
      active: sql<number>`coalesce(sum(case when ${contacts.unsubscribedAt} is null then 1 else 0 end), 0)`,
      total: count(contacts.id),
    })
    .from(contacts)
    .where(eq(contacts.audienceId, audienceId));
}

function audienceRecord(
  row:
    | typeof audiences.$inferSelect
    | Pick<typeof audiences.$inferSelect, keyof typeof audienceSelection>,
  counts: { activeContactCount: number; contactCount: number },
): AudienceRecord {
  return { ...row, ...counts };
}

export async function listAudiences(input: {
  actorUserId: string;
  orgId: string;
  search?: string | null;
}): Promise<AudienceRecord[]> {
  const search = safeConsoleSearchQuery(input.search);
  const [[membership], rows] = await db.batch([
    audienceMembershipQuery(input),
    db
      .select({
        ...audienceSelection,
        active: sql<number>`coalesce(sum(case when ${contacts.id} is not null and ${contacts.unsubscribedAt} is null then 1 else 0 end), 0)`,
        total: count(contacts.id),
      })
      .from(audiences)
      .leftJoin(contacts, eq(contacts.audienceId, audiences.id))
      .where(
        and(
          eq(audiences.orgId, input.orgId),
          search ? containsInsensitive(audiences.name, search) : undefined,
        ),
      )
      .groupBy(
        audiences.id,
        audiences.name,
        audiences.createdAt,
        audiences.updatedAt,
      )
      .orderBy(desc(audiences.updatedAt), byName(audiences.name), asc(audiences.id)),
  ]);
  assertAudiencePermission(membership, "audiences.read");
  return rows.map(({ active, total, ...row }) => ({
    ...row,
    activeContactCount: Number(active ?? 0),
    contactCount: Number(total ?? 0),
  }));
}

export type SendableAudience = { id: string; name: string; recipientCount: number };

/**
 * Audiences with the number of people a broadcast to each would reach now. That is
 * fewer than its active contacts if some of them are suppressed, or have opted out
 * of all of the organisation's mail. Those lists are short, so start from them.
 */
export async function listSendableAudiences(input: {
  actorUserId: string;
  orgId: string;
}): Promise<SendableAudience[]> {
  const [records, blocked] = await Promise.all([
    listAudiences(input),
    db.all<{ audienceId: string; people: number }>(sql`
      select listed.audience_id as "audienceId", count(*) as people
      from (
        select email from ${emailSuppressions} where org_id = ${input.orgId}
        union
        select email from ${contacts}
        where org_id = ${input.orgId} and audience_id is null and unsubscribed_at is not null
      ) as blocked
      join ${contacts} as listed on listed.org_id = ${input.orgId} and listed.email = blocked.email
      where listed.audience_id is not null and listed.unsubscribed_at is null
      group by listed.audience_id
    `),
  ]);
  const blockedIn = new Map(blocked.map(({ audienceId, people }) => [audienceId, people]));
  return records.map(({ activeContactCount, id, name }) => ({
    id,
    name,
    recipientCount: activeContactCount - (blockedIn.get(id) ?? 0),
  }));
}

export async function getAudience(input: {
  actorUserId: string;
  audienceId: string;
  orgId: string;
}): Promise<AudienceRecord> {
  if (!UUID_PATTERN.test(input.audienceId)) {
    await requireOrganizationPermission({ ...input, permission: "audiences.read" });
    throw new AudienceError("AUDIENCE_NOT_FOUND");
  }
  const [[membership], [row], [countRow]] = await db.batch([
    audienceMembershipQuery(input),
    db
      .select(audienceSelection)
      .from(audiences)
      .where(
        and(eq(audiences.id, input.audienceId), eq(audiences.orgId, input.orgId)),
      )
      .limit(1),
    audienceCountsQuery(input.audienceId),
  ]);
  assertAudiencePermission(membership, "audiences.read");
  if (!row) throw new AudienceError("AUDIENCE_NOT_FOUND");
  return audienceRecord(row, {
    activeContactCount: Number(countRow?.active ?? 0),
    contactCount: Number(countRow?.total ?? 0),
  });
}

export async function createAudience(input: {
  actorUserId: string;
  now?: Date;
  orgId: string;
  payload: unknown;
}): Promise<AudienceRecord> {
  let definition: ReturnType<typeof parseCreateAudienceInput>;
  try {
    definition = parseCreateAudienceInput(input.payload);
  } catch (error) {
    await requireOrganizationPermission({ ...input, permission: "audiences.manage" });
    throw error;
  }
  const now = input.now ?? new Date();
  const id = crypto.randomUUID();
  const actorCanManage = actorHasAudiencePermission(input, "audiences.manage");
  try {
    const [[membership], , [created]] = await db.batch([
      audienceMembershipQuery(input),
      db.run(sql`
        insert into ${audiences}
          (id, org_id, name, created_at, updated_at)
        select ${id}, ${input.orgId}, ${definition.name}, ${now.getTime()}, ${now.getTime()}
        where ${actorCanManage}
      `),
      db
        .select(audienceSelection)
        .from(audiences)
        .where(eq(audiences.id, id))
        .limit(1),
    ]);
    assertAudiencePermission(membership, "audiences.manage");
    if (!created) throw new AudienceError("AUDIENCE_NOT_FOUND");
    return audienceRecord(created, { activeContactCount: 0, contactCount: 0 });
  } catch (error) {
    if (isUniqueViolation(error)) throw new AudienceError("AUDIENCE_EXISTS");
    throw error;
  }
}

export async function updateAudience(input: {
  actorUserId: string;
  audienceId: string;
  now?: Date;
  orgId: string;
  payload: unknown;
}): Promise<AudienceRecord> {
  if (!UUID_PATTERN.test(input.audienceId)) {
    await requireOrganizationPermission({ ...input, permission: "audiences.manage" });
    throw new AudienceError("AUDIENCE_NOT_FOUND");
  }
  let definition: ReturnType<typeof parseUpdateAudienceInput>;
  try {
    definition = parseUpdateAudienceInput(input.payload);
  } catch (error) {
    await requireOrganizationPermission({ ...input, permission: "audiences.manage" });
    throw error;
  }
  try {
    const [[membership], [updated], [countRow]] = await db.batch([
      audienceMembershipQuery(input),
      db
        .update(audiences)
        .set({ ...definition, updatedAt: input.now ?? new Date() })
        .where(
          and(
            eq(audiences.id, input.audienceId),
            eq(audiences.orgId, input.orgId),
            actorHasAudiencePermission(input, "audiences.manage"),
          ),
        )
        .returning(audienceSelection),
      audienceCountsQuery(input.audienceId),
    ]);
    assertAudiencePermission(membership, "audiences.manage");
    if (!updated) throw new AudienceError("AUDIENCE_NOT_FOUND");
    return audienceRecord(updated, {
      activeContactCount: Number(countRow?.active ?? 0),
      contactCount: Number(countRow?.total ?? 0),
    });
  } catch (error) {
    if (isUniqueViolation(error)) throw new AudienceError("AUDIENCE_EXISTS");
    throw error;
  }
}

export async function deleteAudience(input: {
  actorUserId: string;
  audienceId: string;
  orgId: string;
}): Promise<void> {
  if (!UUID_PATTERN.test(input.audienceId)) {
    await requireOrganizationPermission({ ...input, permission: "audiences.delete" });
    throw new AudienceError("AUDIENCE_NOT_FOUND");
  }
  const [[membership], , , deleted] = await db.batch([
    audienceMembershipQuery(input),
    ...suppressBeforeDeleting(
      and(
        eq(contacts.audienceId, input.audienceId),
        eq(contacts.orgId, input.orgId),
        actorHasAudiencePermission(input, "audiences.delete"),
      ),
    ),
    db
      .delete(audiences)
      .where(
        and(
          eq(audiences.id, input.audienceId),
          eq(audiences.orgId, input.orgId),
          actorHasAudiencePermission(input, "audiences.delete"),
        ),
      )
      .returning({ id: audiences.id }),
  ]);
  assertAudiencePermission(membership, "audiences.delete");
  if (deleted.length !== 1) throw new AudienceError("AUDIENCE_NOT_FOUND");
}

function contactFilter(input: { audienceId: string; search?: string | null }) {
  const search = safeConsoleSearchQuery(input.search);
  return and(
    eq(contacts.audienceId, input.audienceId),
    search
      ? or(
          containsInsensitive(contacts.email, search),
          containsInsensitive(contacts.name, search),
        )
      : undefined,
  );
}

/** An audience's contacts by address: all of them, or up to `limit` after one. */
export async function listContacts(input: {
  actorUserId: string;
  /** The ID of the last contact already received. */
  after?: string | null;
  audienceId: string;
  limit?: number;
  orgId: string;
  search?: string | null;
}): Promise<ContactRecord[]> {
  if (!UUID_PATTERN.test(input.audienceId)) {
    await requireOrganizationPermission({ ...input, permission: "audiences.read" });
    throw new AudienceError("AUDIENCE_NOT_FOUND");
  }
  const { limit } = input;
  if (
    limit !== undefined &&
    !(Number.isInteger(limit) && limit >= 1 && limit <= MAX_CONTACT_LIST_LIMIT)
  ) {
    await requireOrganizationPermission({ ...input, permission: "audiences.read" });
    throw new AudienceError("VALIDATION_ERROR", [
      { field: "limit", message: `Must be a whole number from 1 to ${MAX_CONTACT_LIST_LIMIT}.` },
    ]);
  }
  let start: SQL | undefined;
  if (input.after) {
    const [[membership], [last]] = await db.batch([
      audienceMembershipQuery(input),
      db
        .select({ email: contacts.email, id: contacts.id })
        .from(contacts)
        .where(
          and(
            eq(contacts.id, input.after),
            eq(contacts.audienceId, input.audienceId),
            eq(contacts.orgId, input.orgId),
          ),
        )
        .limit(1),
    ]);
    assertAudiencePermission(membership, "audiences.read");
    if (!last) {
      throw new AudienceError("VALIDATION_ERROR", [
        { field: "after", message: "Use the ID of the last contact you received." },
      ]);
    }
    start = sql`(${contacts.email}, ${contacts.id}) > (${last.email}, ${last.id})`;
  }
  const [[membership], [audience], rows] = await db.batch([
    audienceMembershipQuery(input),
    db
      .select({ id: audiences.id })
      .from(audiences)
      .where(
        and(eq(audiences.id, input.audienceId), eq(audiences.orgId, input.orgId)),
      )
      .limit(1),
    db
      .select(contactSelection)
      .from(contacts)
      .where(and(contactFilter(input), start))
      .orderBy(asc(contacts.email), asc(contacts.id))
      // SQLite reads a negative limit as none.
      .limit(limit ?? -1),
  ]);
  assertAudiencePermission(membership, "audiences.read");
  if (!audience) throw new AudienceError("AUDIENCE_NOT_FOUND");
  return rows;
}

/** One page of an audience's contacts, by address, and how many match in all. */
export async function listContactPage(input: {
  actorUserId: string;
  audienceId: string;
  orgId: string;
  /** From 1. A page past the end gives the last one. */
  page: number;
  search?: string | null;
}): Promise<{ contacts: ContactRecord[]; page: number; total: number; totalPages: number }> {
  requireId(input.audienceId, "AUDIENCE_NOT_FOUND");
  const read = async (page: number) => {
    const [[membership], [audience], rows, [matching]] = await db.batch([
      audienceMembershipQuery(input),
      audienceExistsQuery(input),
      db
        .select(contactSelection)
        .from(contacts)
        .where(contactFilter(input))
        .orderBy(asc(contacts.email), asc(contacts.id))
        .limit(CONTACT_PAGE_SIZE)
        .offset((page - 1) * CONTACT_PAGE_SIZE),
      db.select({ total: count() }).from(contacts).where(contactFilter(input)),
    ]);
    assertAudiencePermission(membership, "audiences.read");
    if (!audience) throw new AudienceError("AUDIENCE_NOT_FOUND");
    const total = Number(matching?.total ?? 0);
    return {
      contacts: rows,
      page,
      total,
      totalPages: Math.max(1, Math.ceil(total / CONTACT_PAGE_SIZE)),
    };
  };

  const requested = Number.isSafeInteger(input.page) && input.page > 0 ? input.page : 1;
  const found = await read(Math.min(requested, 1_000_000));
  return found.page > found.totalPages ? read(found.totalPages) : found;
}

export async function getContact(input: {
  actorUserId: string;
  audienceId: string;
  contactId: string;
  orgId: string;
}): Promise<ContactRecord> {
  if (!UUID_PATTERN.test(input.audienceId)) {
    await requireOrganizationPermission({ ...input, permission: "audiences.read" });
    throw new AudienceError("AUDIENCE_NOT_FOUND");
  }
  if (!UUID_PATTERN.test(input.contactId)) {
    await requireOrganizationPermission({ ...input, permission: "audiences.read" });
    throw new AudienceError("CONTACT_NOT_FOUND");
  }
  const [[membership], [row]] = await db.batch([
    audienceMembershipQuery(input),
    db
      .select(contactSelection)
      .from(contacts)
      .innerJoin(audiences, eq(audiences.id, contacts.audienceId))
      .where(
        and(
          eq(contacts.id, input.contactId),
          eq(contacts.audienceId, input.audienceId),
          eq(audiences.orgId, input.orgId),
        ),
      )
      .limit(1),
  ]);
  assertAudiencePermission(membership, "audiences.read");
  if (!row) throw new AudienceError("CONTACT_NOT_FOUND");
  return row;
}

export async function createContact(input: {
  actorUserId: string;
  audienceId: string;
  now?: Date;
  orgId: string;
  payload: unknown;
}): Promise<ContactRecord> {
  if (!UUID_PATTERN.test(input.audienceId)) {
    await requireOrganizationPermission({ ...input, permission: "audiences.manage" });
    throw new AudienceError("AUDIENCE_NOT_FOUND");
  }
  let definition: ReturnType<typeof parseCreateContactInput>;
  try {
    definition = parseCreateContactInput(input.payload);
  } catch (error) {
    await requireOrganizationPermission({ ...input, permission: "audiences.manage" });
    throw error;
  }
  const now = input.now ?? new Date();
  const actorCanManage = actorHasAudiencePermission(input, "audiences.manage");
  try {
    const contactId = crypto.randomUUID();
    // Check membership, insert only while the actor has permission and the
    // audience belongs to the org, apply any existing unsubscribe suppression,
    // and read back the contact in one atomic batch.
    const [[membership], , , [created]] = await db.batch([
      audienceMembershipQuery(input),
      db.run(sql`
        insert into ${contacts}
          (id, org_id, audience_id, email, name, created_at, updated_at)
        select ${contactId}, ${input.orgId}, ${audiences.id}, ${definition.email},
               ${definition.name}, ${now.getTime()}, ${now.getTime()}
        from ${audiences}
        where ${eq(audiences.id, input.audienceId)}
          and ${audiences.orgId} = ${input.orgId}
          and ${actorCanManage}
      `),
      db
        .update(contacts)
        .set({ unsubscribedAt: now, updatedAt: now })
        .where(
          and(
            eq(contacts.id, contactId),
            actorCanManage,
            sql`exists (select 1 from ${emailSuppressions} where ${emailSuppressions.orgId} = ${input.orgId} and ${emailSuppressions.email} = ${definition.email} and ${emailSuppressions.reason} = 'unsubscribed')`,
          ),
        ),
      db
        .select(contactSelection)
        .from(contacts)
        .where(eq(contacts.id, contactId))
        .limit(1),
    ]);
    assertAudiencePermission(membership, "audiences.manage");
    if (!created) throw new AudienceError("AUDIENCE_NOT_FOUND");
    return created;
  } catch (error) {
    if (isUniqueViolation(error)) throw new AudienceError("CONTACT_EXISTS");
    throw error;
  }
}

export async function updateContact(input: {
  actorUserId: string;
  audienceId: string;
  contactId: string;
  now?: Date;
  orgId: string;
  payload: unknown;
}): Promise<ContactRecord> {
  if (!UUID_PATTERN.test(input.contactId)) {
    await requireOrganizationPermission({ ...input, permission: "audiences.manage" });
    throw new AudienceError("CONTACT_NOT_FOUND");
  }
  if (!UUID_PATTERN.test(input.audienceId)) {
    await requireOrganizationPermission({ ...input, permission: "audiences.manage" });
    throw new AudienceError("AUDIENCE_NOT_FOUND");
  }
  let changes: ReturnType<typeof parseUpdateContactInput>;
  try {
    changes = parseUpdateContactInput(input.payload);
  } catch (error) {
    const [[membership], [audience]] = await db.batch([
      audienceMembershipQuery(input),
      audienceExistsQuery(input),
    ]);
    assertAudiencePermission(membership, "audiences.manage");
    if (!audience) throw new AudienceError("AUDIENCE_NOT_FOUND");
    throw error;
  }
  const now = input.now ?? new Date();
  const actorCanManage = actorHasAudiencePermission(input, "audiences.manage");
  try {
    if (changes.email !== undefined) {
      const [[membership], [audience], updatedRows, suppressedRows] = await db.batch([
        audienceMembershipQuery(input),
        audienceExistsQuery(input),
        db
          .update(contacts)
          .set({ ...changes, updatedAt: now })
          .where(
            and(
              eq(contacts.id, input.contactId),
              eq(contacts.audienceId, input.audienceId),
              eq(contacts.orgId, input.orgId),
              actorCanManage,
            ),
          )
          .returning(contactSelection),
        db
          .update(contacts)
          .set({
            unsubscribedAt: sql`coalesce(${contacts.unsubscribedAt}, ${now.getTime()})`,
            updatedAt: now,
          })
          .where(
            and(
              eq(contacts.id, input.contactId),
              eq(contacts.audienceId, input.audienceId),
              eq(contacts.orgId, input.orgId),
              actorCanManage,
              sql`exists (select 1 from ${emailSuppressions} where ${emailSuppressions.orgId} = ${input.orgId} and ${emailSuppressions.email} = ${changes.email} and ${emailSuppressions.reason} = 'unsubscribed')`,
            ),
          )
          .returning(contactSelection),
      ]);
      assertAudiencePermission(membership, "audiences.manage");
      if (!audience) throw new AudienceError("AUDIENCE_NOT_FOUND");
      const updated = suppressedRows[0] ?? updatedRows[0];
      if (!updated) throw new AudienceError("CONTACT_NOT_FOUND");
      return updated;
    }

    const [[membership], [audience], [updated]] = await db.batch([
      audienceMembershipQuery(input),
      audienceExistsQuery(input),
      db
        .update(contacts)
        .set({ ...changes, updatedAt: now })
        .where(
          and(
            eq(contacts.id, input.contactId),
            eq(contacts.audienceId, input.audienceId),
            eq(contacts.orgId, input.orgId),
            actorCanManage,
          ),
        )
        .returning(contactSelection),
    ]);
    assertAudiencePermission(membership, "audiences.manage");
    if (!audience) throw new AudienceError("AUDIENCE_NOT_FOUND");
    if (!updated) throw new AudienceError("CONTACT_NOT_FOUND");
    return updated;
  } catch (error) {
    if (isUniqueViolation(error)) throw new AudienceError("CONTACT_EXISTS");
    throw error;
  }
}

/**
 * Put somebody who opted out back, because they asked. Refused while the address
 * is suppressed, as no mail would reach it. The organisation's own contact for the
 * address goes with it, since that one keeps it out of every audience. The other
 * audiences are opted out one by one instead, as nobody asked for those.
 */
export async function resubscribeContact(input: {
  actorUserId: string;
  audienceId: string;
  contactId: string;
  now?: Date;
  orgId: string;
}): Promise<void> {
  if (!UUID_PATTERN.test(input.contactId) || !UUID_PATTERN.test(input.audienceId)) {
    await requireOrganizationPermission({ ...input, permission: "audiences.manage" });
    throw new AudienceError("CONTACT_NOT_FOUND");
  }
  const contact = and(
    eq(contacts.id, input.contactId),
    eq(contacts.audienceId, input.audienceId),
    eq(contacts.orgId, input.orgId),
  );
  const now = input.now ?? new Date();
  const allowed = and(
    eq(contacts.orgId, input.orgId),
    sql`${contacts.email} = (select email from ${contacts} where ${contact})`,
    actorHasAudiencePermission(input, "audiences.manage"),
    sql`not exists (select 1 from ${emailSuppressions}
      where org_id = ${input.orgId} and email = (select email from ${contacts} where ${contact}))`,
  );
  const optedOutOfAll = sql`(select unsubscribed_at from ${contacts} where org_id = ${input.orgId}
    and audience_id is null and email = (select email from ${contacts} where ${contact}))`;
  const [[membership], [found], [suppression], , updated] = await db.batch([
    audienceMembershipQuery(input),
    db.select({ id: contacts.id }).from(contacts).where(contact).limit(1),
    db
      .select({ id: emailSuppressions.id })
      .from(emailSuppressions)
      .innerJoin(
        contacts,
        and(eq(contacts.orgId, emailSuppressions.orgId), eq(contacts.email, emailSuppressions.email)),
      )
      .where(contact)
      .limit(1),
    db
      .update(contacts)
      .set({ unsubscribedAt: optedOutOfAll, updatedAt: now })
      .where(
        and(
          allowed,
          ne(contacts.id, input.contactId),
          isNotNull(contacts.audienceId),
          isNull(contacts.unsubscribedAt),
          sql`${optedOutOfAll} is not null`,
        ),
      ),
    db
      .update(contacts)
      .set({ unsubscribedAt: null, updatedAt: now })
      .where(and(allowed, or(eq(contacts.id, input.contactId), isNull(contacts.audienceId))))
      .returning({ id: contacts.id }),
  ]);
  assertAudiencePermission(membership, "audiences.manage");
  if (!found) throw new AudienceError("CONTACT_NOT_FOUND");
  if (suppression || updated.length === 0) {
    throw new AudienceError("VALIDATION_ERROR", [
      {
        field: "contact",
        message: "That address is on the suppression list. Remove it there first, then subscribe it again.",
      },
    ]);
  }
}

export async function deleteContact(input: {
  actorUserId: string;
  audienceId: string;
  contactId: string;
  orgId: string;
}): Promise<void> {
  if (!UUID_PATTERN.test(input.contactId)) {
    await requireOrganizationPermission({ ...input, permission: "audiences.delete" });
    throw new AudienceError("CONTACT_NOT_FOUND");
  }
  if (!UUID_PATTERN.test(input.audienceId)) {
    await requireOrganizationPermission({ ...input, permission: "audiences.delete" });
    throw new AudienceError("AUDIENCE_NOT_FOUND");
  }
  const contact = and(
    eq(contacts.id, input.contactId),
    eq(contacts.audienceId, input.audienceId),
    eq(contacts.orgId, input.orgId),
    actorHasAudiencePermission(input, "audiences.delete"),
  );
  const [[membership], [audience], , , deleted] = await db.batch([
    audienceMembershipQuery(input),
    audienceExistsQuery(input),
    ...suppressBeforeDeleting(contact),
    db.delete(contacts).where(contact).returning({ id: contacts.id }),
  ]);
  assertAudiencePermission(membership, "audiences.delete");
  if (!audience) throw new AudienceError("AUDIENCE_NOT_FOUND");
  if (deleted.length !== 1) throw new AudienceError("CONTACT_NOT_FOUND");
}

export async function deleteUnsubscribedContacts(input: {
  actorUserId: string;
  audienceId: string;
  orgId: string;
}): Promise<{ deleted: number }> {
  if (!UUID_PATTERN.test(input.audienceId)) {
    await requireOrganizationPermission({ ...input, permission: "audiences.delete" });
    throw new AudienceError("AUDIENCE_NOT_FOUND");
  }
  const unsubscribed = and(
    eq(contacts.audienceId, input.audienceId),
    eq(contacts.orgId, input.orgId),
    isNotNull(contacts.unsubscribedAt),
    actorHasAudiencePermission(input, "audiences.delete"),
  );
  const [[membership], [audience], , , deleted] = await db.batch([
    audienceMembershipQuery(input),
    audienceExistsQuery(input),
    ...suppressBeforeDeleting(unsubscribed),
    db.delete(contacts).where(unsubscribed).returning({ id: contacts.id }),
  ]);
  assertAudiencePermission(membership, "audiences.delete");
  if (!audience) throw new AudienceError("AUDIENCE_NOT_FOUND");
  return { deleted: deleted.length };
}

export async function importContacts(input: {
  actorUserId: string;
  audienceId: string;
  csv: string;
  now?: Date;
  orgId: string;
}): Promise<ContactImportResult> {
  await requireOrganizationPermission({ ...input, permission: "audiences.manage" });
  requireId(input.audienceId, "AUDIENCE_NOT_FOUND");
  const parsed = parseContactCsv(input.csv);
  const now = input.now ?? new Date();
  if (!Number.isFinite(now.getTime())) {
    throw new RangeError("Contact import timestamp must be a valid date.");
  }

  let audienceRow: { id: string } | undefined;
  let existing: Array<{
    email: string;
    id: string;
    name: string | null;
    unsubscribedAt: Date | null;
  }> = [];
  let suppressedRows: Array<{ email: string }> = [];
  if (parsed.rows.length > 0) {
    const emailChunks = jsonChunks(parsed.rows.map((row) => row.email));
    const readBatch: BatchStatement[] = [
      audienceExistsQuery(input),
      ...emailChunks.map((chunk) =>
        db
          .select({
            email: contacts.email,
            id: contacts.id,
            name: contacts.name,
            unsubscribedAt: contacts.unsubscribedAt,
          })
          .from(contacts)
          .where(
            and(
              eq(contacts.audienceId, input.audienceId),
              eq(contacts.orgId, input.orgId),
              inArray(
                contacts.email,
                sql`(select value from json_each(${chunk}))`,
              ),
            ),
          ),
      ),
      ...emailChunks.map((chunk) =>
        db
          .select({ email: emailSuppressions.email })
          .from(emailSuppressions)
          .where(
            and(
              eq(emailSuppressions.orgId, input.orgId),
              eq(emailSuppressions.reason, "unsubscribed"),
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
    audienceRow = (readResults[0] as Array<{ id: string }>)[0];
    existing = readResults
      .slice(1, 1 + emailChunks.length)
      .flatMap(
        (rows) =>
          rows as Array<{
            email: string;
            id: string;
            name: string | null;
            unsubscribedAt: Date | null;
          }>,
      );
    suppressedRows = readResults
      .slice(1 + emailChunks.length)
      .flatMap((rows) => rows as Array<{ email: string }>);
  } else {
    const [audienceRows] = await db.batch([audienceExistsQuery(input)]);
    audienceRow = audienceRows[0];
  }
  if (!audienceRow) throw new AudienceError("AUDIENCE_NOT_FOUND");
  const existingByEmail = new Map(existing.map((contact) => [contact.email, contact]));
  const suppressedUnsubscribed = new Set(suppressedRows.map((row) => row.email));
  const actorCanManage = actorHasAudiencePermission(input, "audiences.manage");

  let created = 0;
  let updated = 0;
  let unchanged = 0;
  const inserts: Array<{ e: string; i: string; n: string | null; u: number | null }> = [];
  const updates: Array<{ i: string; n: string | null; u: number | null }> = [];
  const mutationStatements: BatchStatement[] = [];
  for (const row of parsed.rows) {
    const current = existingByEmail.get(row.email);
    const unsubscribedAt = suppressedUnsubscribed.has(row.email) ? now : null;
    if (!current) {
      inserts.push({
        e: row.email,
        i: crypto.randomUUID(),
        n: row.name ?? null,
        u: unsubscribedAt ? unsubscribedAt.getTime() : null,
      });
      created += 1;
      continue;
    }
    const name = row.name === undefined ? current.name : row.name;
    if (current.name !== name || (unsubscribedAt && !current.unsubscribedAt)) {
      updates.push({
        i: current.id,
        n: name,
        u:
          unsubscribedAt && !current.unsubscribedAt
            ? unsubscribedAt.getTime()
            : null,
      });
      updated += 1;
    } else unchanged += 1;
  }
  for (const chunk of jsonChunks(updates)) {
    mutationStatements.push(
      db.run(sql`
        update ${contacts}
        set name = json_extract(src.value, '$.n'),
            unsubscribed_at = coalesce(${contacts.unsubscribedAt}, json_extract(src.value, '$.u')),
            updated_at = ${now.getTime()}
        from json_each(${chunk}) as src
        where ${contacts.id} = json_extract(src.value, '$.i')
          and ${contacts.orgId} = ${input.orgId}
          and ${eq(contacts.audienceId, input.audienceId)}
          and ${actorCanManage}
      `),
    );
  }
  for (const chunk of jsonChunks(inserts)) {
    mutationStatements.push(
      db.run(sql`
        insert into ${contacts}
          (id, org_id, audience_id, email, name, unsubscribed_at, created_at, updated_at)
        select json_extract(value, '$.i'), ${input.orgId}, ${audiences.id},
               json_extract(value, '$.e'), json_extract(value, '$.n'),
               json_extract(value, '$.u'), ${now.getTime()}, ${now.getTime()}
        from ${audiences}, json_each(${chunk})
        where ${eq(audiences.id, input.audienceId)}
          and ${audiences.orgId} = ${input.orgId}
          and ${actorCanManage}
      `),
    );
  }

  if (mutationStatements.length > 0) {
    // Re-check membership and audience existence atomically with all writes:
    // if the actor was demoted or the audience deleted, zero rows commit.
    const writeBatch: BatchStatement[] = [
      audienceMembershipQuery(input),
      audienceExistsQuery(input),
      ...mutationStatements,
    ];
    const writeResults = await db.batch(
      writeBatch as [BatchStatement, ...BatchStatement[]],
    );
    const [writeMembership] = writeResults[0] as Array<{ role: string }>;
    const [writeAudience] = writeResults[1] as Array<{ id: string }>;
    assertAudiencePermission(writeMembership, "audiences.manage");
    if (!writeAudience) throw new AudienceError("AUDIENCE_NOT_FOUND");
  }

  return {
    created,
    importedAt: now,
    inputRows: parsed.inputRows,
    unchanged,
    uniqueRows: parsed.rows.length,
    updated,
  };
}

/**
 * The contacts of one audience that may be mailed: not unsubscribed here, not
 * unsubscribed on the organisation-level contact for the same address, and not
 * suppressed.
 */
export async function getActiveAudienceContacts(input: {
  audienceId: string;
  orgId: string;
}): Promise<AudienceRecipient[]> {
  requireId(input.audienceId, "AUDIENCE_NOT_FOUND");
  const orgContacts = alias(contacts, "org_contacts");
  const [[audience], rows] = await db.batch([
    audienceExistsQuery(input),
    db
      .select({ email: contacts.email, id: contacts.id, name: contacts.name })
      .from(contacts)
      .leftJoin(
        emailSuppressions,
        and(
          eq(emailSuppressions.orgId, input.orgId),
          eq(emailSuppressions.email, contacts.email),
        ),
      )
      .where(
        and(
          eq(contacts.audienceId, input.audienceId),
          isNull(contacts.unsubscribedAt),
          isNull(emailSuppressions.id),
          notExists(
            db
              .select({ id: orgContacts.id })
              .from(orgContacts)
              .where(
                and(
                  eq(orgContacts.orgId, input.orgId),
                  eq(orgContacts.email, contacts.email),
                  isNull(orgContacts.audienceId),
                  isNotNull(orgContacts.unsubscribedAt),
                ),
              ),
          ),
        ),
      )
      .orderBy(asc(contacts.createdAt), asc(contacts.id)),
  ]);
  if (!audience) throw new AudienceError("AUDIENCE_NOT_FOUND");
  return rows.map((row, position) => ({ ...row, position }));
}
