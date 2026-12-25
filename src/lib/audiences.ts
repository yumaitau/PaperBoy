import { and, asc, count, desc, eq, inArray, isNotNull, isNull, or, sql } from "drizzle-orm";
import { db } from "@/db";
import { audiences, contacts, emailSuppressions, orgMembers } from "@/db/schema";
import {
  AudienceError,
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
import { jsonValues } from "@/lib/d1-bulk";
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

// D1 caps bound parameters at 100 per statement.
const CONTACT_ROWS_PER_INSERT = 8; // 11 columns per row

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
          input.search
            ? containsInsensitive(audiences.name, input.search)
            : undefined,
        ),
      )
      .groupBy(
        audiences.id,
        audiences.name,
        audiences.createdAt,
        audiences.updatedAt,
      )
      .orderBy(desc(audiences.updatedAt), asc(audiences.name), asc(audiences.id)),
  ]);
  assertAudiencePermission(membership, "audiences.read");
  return rows.map(({ active, total, ...row }) => ({
    ...row,
    activeContactCount: Number(active ?? 0),
    contactCount: Number(total ?? 0),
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
  await requireOrganizationPermission({ ...input, permission: "audiences.manage" });
  const definition = parseCreateAudienceInput(input.payload);
  const now = input.now ?? new Date();
  try {
    const [created] = await db
      .insert(audiences)
      .values({ ...definition, createdAt: now, orgId: input.orgId, updatedAt: now })
      .returning(audienceSelection);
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
  const [[membership], deleted] = await db.batch([
    audienceMembershipQuery(input),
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

export async function listContacts(input: {
  actorUserId: string;
  audienceId: string;
  orgId: string;
  search?: string | null;
}): Promise<ContactRecord[]> {
  if (!UUID_PATTERN.test(input.audienceId)) {
    await requireOrganizationPermission({ ...input, permission: "audiences.read" });
    throw new AudienceError("AUDIENCE_NOT_FOUND");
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
      .where(
        and(
          eq(contacts.audienceId, input.audienceId),
          input.search
            ? or(
                containsInsensitive(contacts.email, input.search),
                containsInsensitive(contacts.name, input.search),
              )
            : undefined,
        ),
      )
      .orderBy(asc(contacts.email), asc(contacts.id)),
  ]);
  assertAudiencePermission(membership, "audiences.read");
  if (!audience) throw new AudienceError("AUDIENCE_NOT_FOUND");
  return rows;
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
        where ${audiences.id} = ${input.audienceId}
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
  const [[membership], [audience], deleted] = await db.batch([
    audienceMembershipQuery(input),
    audienceExistsQuery(input),
    db
      .delete(contacts)
      .where(
        and(
          eq(contacts.id, input.contactId),
          eq(contacts.audienceId, input.audienceId),
          eq(contacts.orgId, input.orgId),
          actorHasAudiencePermission(input, "audiences.delete"),
        ),
      )
      .returning({ id: contacts.id }),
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
  const [[membership], [audience], deleted] = await db.batch([
    audienceMembershipQuery(input),
    audienceExistsQuery(input),
    db
      .delete(contacts)
      .where(
        and(
          eq(contacts.audienceId, input.audienceId),
          eq(contacts.orgId, input.orgId),
          isNotNull(contacts.unsubscribedAt),
          actorHasAudiencePermission(input, "audiences.delete"),
        ),
      )
      .returning({ id: contacts.id }),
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

  const existingQuery = db
    .select(contactSelection)
    .from(contacts)
    .where(
      and(
        eq(contacts.audienceId, input.audienceId),
        eq(contacts.orgId, input.orgId),
      ),
    );
  let audienceRow: { id: string } | undefined;
  let existing: Awaited<typeof existingQuery>;
  let suppressedRows: Array<{ email: string }> = [];
  if (parsed.rows.length > 0) {
    let audienceRows: Array<{ id: string }>;
    [audienceRows, existing, suppressedRows] = await db.batch([
      audienceExistsQuery(input),
      existingQuery,
      db
        .select({ email: emailSuppressions.email })
        .from(emailSuppressions)
        .where(
          and(
            eq(emailSuppressions.orgId, input.orgId),
            eq(emailSuppressions.reason, "unsubscribed"),
            inArray(
              emailSuppressions.email,
              jsonValues(parsed.rows.map((row) => row.email)),
            ),
          ),
        ),
    ]);
    audienceRow = audienceRows[0];
  } else {
    const [audienceRows, existingRows] = await db.batch([
      audienceExistsQuery(input),
      existingQuery,
    ]);
    audienceRow = audienceRows[0];
    existing = existingRows;
  }
  if (!audienceRow) throw new AudienceError("AUDIENCE_NOT_FOUND");
  const existingByEmail = new Map(existing.map((contact) => [contact.email, contact]));
  const suppressedUnsubscribed = new Set(suppressedRows.map((row) => row.email));

  let created = 0;
  let updated = 0;
  let unchanged = 0;
  const inserts: (typeof contacts.$inferInsert)[] = [];
  const statements: BatchStatement[] = [];
  for (const row of parsed.rows) {
    const current = existingByEmail.get(row.email);
    const unsubscribedAt = suppressedUnsubscribed.has(row.email) ? now : null;
    if (!current) {
      inserts.push({
        ...row,
        audienceId: input.audienceId,
        createdAt: now,
        id: crypto.randomUUID(),
        orgId: input.orgId,
        unsubscribedAt,
        updatedAt: now,
      });
      created += 1;
    } else if (
      current.name !== row.name ||
      (unsubscribedAt && !current.unsubscribedAt)
    ) {
      statements.push(
        db
          .update(contacts)
          .set({
            ...(current.name !== row.name ? { name: row.name } : {}),
            ...(unsubscribedAt && !current.unsubscribedAt
              ? { unsubscribedAt }
              : {}),
            updatedAt: now,
          })
          .where(and(eq(contacts.id, current.id), eq(contacts.orgId, input.orgId))),
      );
      updated += 1;
    } else unchanged += 1;
  }
  for (let offset = 0; offset < inserts.length; offset += CONTACT_ROWS_PER_INSERT) {
    statements.push(
      db.insert(contacts).values(inserts.slice(offset, offset + CONTACT_ROWS_PER_INSERT)),
    );
  }

  if (statements.length > 0) {
    // All rows commit together; a concurrent insert of the same email fails
    // the whole batch with a unique violation, as the transaction did.
    await db.batch(statements as [BatchStatement, ...BatchStatement[]]);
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

export async function getActiveAudienceContacts(input: {
  audienceId: string;
  orgId: string;
}): Promise<AudienceRecipient[]> {
  requireId(input.audienceId, "AUDIENCE_NOT_FOUND");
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
        ),
      )
      .orderBy(asc(contacts.createdAt), asc(contacts.id)),
  ]);
  if (!audience) throw new AudienceError("AUDIENCE_NOT_FOUND");
  return rows.map((row, position) => ({ ...row, position }));
}
