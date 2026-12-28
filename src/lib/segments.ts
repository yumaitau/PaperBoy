import { and, asc, eq, inArray, isNotNull, isNull, ne, notExists, sql, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import { db } from "@/db";
import {
  contactImports,
  contactProperties,
  contactSegments,
  contactTopics,
  contacts,
  emailSuppressions,
  orgMembers,
  segments,
  topics,
} from "@/db/schema";
import {
  isOrgRole,
  requirePermission,
  rolesWithPermission,
  type OrgPermission,
} from "@/lib/authorization";
import { AudienceError, parseCsvTable } from "@/lib/audience-core";
import { csvDataRows } from "@/lib/csv";
import { jsonChunks, jsonValues } from "@/lib/d1-bulk";
import { suppressBeforeDeleting } from "@/lib/deleted-opt-outs";
import { byName } from "@/lib/name-order";
import {
  MAX_CONTACT_TOPIC_REFS,
  SegmentError,
  contactEmail,
  parseContactImportInput,
  parseCreateContactPropertyInput,
  parseCreateSegmentInput,
  parseCreateTopicInput,
  parseTopLevelCreateContactInput,
  parseTopLevelUpdateContactInput,
  parseUpdateContactPropertyInput,
  parseUpdateSegmentInput,
  parseUpdateTopicInput,
  type ContactImportRecord,
  type ContactPropertyRecord,
  type SegmentContactRecord,
  type SegmentRecord,
  type TopicRecord,
} from "@/lib/segment-core";
import { isPostgresErrorCode } from "@/lib/postgres-errors";

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const segmentSelection = {
  createdAt: segments.createdAt,
  id: segments.id,
  name: segments.name,
  updatedAt: segments.updatedAt,
};

const topicSelection = {
  createdAt: topics.createdAt,
  defaultSubscription: topics.defaultSubscription,
  description: topics.description,
  id: topics.id,
  name: topics.name,
  updatedAt: topics.updatedAt,
  visibility: topics.visibility,
};

const propertySelection = {
  createdAt: contactProperties.createdAt,
  fallbackValue: contactProperties.fallbackValue,
  id: contactProperties.id,
  key: contactProperties.key,
  type: contactProperties.type,
  updatedAt: contactProperties.updatedAt,
};

const contactSelection = {
  audienceId: contacts.audienceId,
  createdAt: contacts.createdAt,
  email: contacts.email,
  firstName: contacts.firstName,
  id: contacts.id,
  lastName: contacts.lastName,
  name: contacts.name,
  properties: contacts.properties,
  unsubscribedAt: contacts.unsubscribedAt,
  updatedAt: contacts.updatedAt,
};

const importSelection = {
  createdAt: contactImports.createdAt,
  createdRows: contactImports.createdRows,
  error: contactImports.error,
  fileName: contactImports.fileName,
  id: contactImports.id,
  skippedRows: contactImports.skippedRows,
  status: contactImports.status,
  totalRows: contactImports.totalRows,
  updatedAt: contactImports.updatedAt,
  updatedRows: contactImports.updatedRows,
};

function isUniqueViolation(error: unknown): boolean {
  return isPostgresErrorCode(error, "23505");
}

function requireId(value: string): void {
  if (!UUID_PATTERN.test(value)) {
    throw new SegmentError("SEGMENT_NOT_FOUND");
  }
}

function segmentMembershipQuery(input: { actorUserId: string; orgId: string }) {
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

function actorHasSegmentPermission(
  input: { actorUserId: string; orgId: string },
  permission: OrgPermission,
) {
  return sql`exists (select 1 from ${orgMembers}
    where ${orgMembers.orgId} = ${input.orgId}
      and ${orgMembers.userId} = ${input.actorUserId}
      and ${inArray(orgMembers.role, rolesWithPermission(permission))})`;
}

function assertSegmentPermission(
  membership: { role: string } | undefined,
  permission: OrgPermission,
): void {
  if (!membership || !isOrgRole(membership.role)) {
    throw new SegmentError("MEMBERSHIP_REQUIRED");
  }

  requirePermission(membership.role, permission);
}

async function requireOrganizationPermission(input: {
  actorUserId: string;
  orgId: string;
  permission: OrgPermission;
}): Promise<void> {
  const [membership] = await segmentMembershipQuery(input);
  assertSegmentPermission(membership, input.permission);
}

function segmentContactCountQuery(segmentId: string) {
  return db
    .select({ total: sql<number>`count(*)` })
    .from(contactSegments)
    .where(eq(contactSegments.segmentId, segmentId));
}

type BatchStatement = Parameters<typeof db.batch>[0][number];

function toSegmentRecord(
  row: { createdAt: Date; id: string; name: string; updatedAt: Date },
  contactCount: number,
): SegmentRecord {
  return { ...row, contactCount };
}

function toTopicRecord(row: {
  createdAt: Date;
  defaultSubscription: string;
  description: string | null;
  id: string;
  name: string;
  updatedAt: Date;
  visibility: string;
}): TopicRecord {
  return {
    ...row,
    defaultSubscription: row.defaultSubscription as "opt_in" | "opt_out",
    visibility: row.visibility as "public" | "private",
  };
}

function toPropertyRecord(row: {
  createdAt: Date;
  fallbackValue: string | null;
  id: string;
  key: string;
  type: string;
  updatedAt: Date;
}): ContactPropertyRecord {
  return { ...row, type: row.type as "string" | "number" };
}

/** Far longer than any import runs: the whole of one happens in one request. */
const IMPORT_ABANDONED_MS = 15 * 60_000;

/**
 * Contacts and the finished status are saved together, so an import still in
 * progress long after it began was cut off and changed nothing.
 */
function toImportRecord(row: {
  createdAt: Date;
  createdRows: number;
  error: string | null;
  fileName: string | null;
  id: string;
  skippedRows: number;
  status: string;
  totalRows: number;
  updatedAt: Date;
  updatedRows: number;
}): ContactImportRecord {
  if (
    row.status === "in_progress" &&
    Date.now() - row.updatedAt.getTime() > IMPORT_ABANDONED_MS
  ) {
    return {
      ...row,
      error: "The import was interrupted and changed no contacts. Send it again.",
      status: "failed",
    };
  }
  return {
    ...row,
    status: row.status as ContactImportRecord["status"],
  };
}

async function membershipsForContacts(
  contactIds: string[],
  orgId: string,
): Promise<Map<string, Pick<SegmentContactRecord, "segments" | "topics">>> {
  const result = new Map<
    string,
    Pick<SegmentContactRecord, "segments" | "topics">
  >();
  if (contactIds.length === 0) return result;

  const [segmentRows, topicRows] = await db.batch([
    db
      .select({
        contactId: contactSegments.contactId,
        id: segments.id,
        name: segments.name,
      })
      .from(contactSegments)
      .innerJoin(segments, eq(segments.id, contactSegments.segmentId))
      .where(
        and(
          inArray(contactSegments.contactId, jsonValues(contactIds)),
          eq(segments.orgId, orgId),
        ),
      )
      .orderBy(byName(segments.name), asc(segments.id)),
    db
      .select({
        contactId: contactTopics.contactId,
        id: topics.id,
        name: topics.name,
        subscription: contactTopics.subscription,
      })
      .from(contactTopics)
      .innerJoin(topics, eq(topics.id, contactTopics.topicId))
      .where(
        and(
          inArray(contactTopics.contactId, jsonValues(contactIds)),
          eq(topics.orgId, orgId),
        ),
      )
      .orderBy(byName(topics.name), asc(topics.id)),
  ]);

  for (const id of contactIds) {
    result.set(id, { segments: [], topics: [] });
  }
  for (const row of segmentRows) {
    result.get(row.contactId)?.segments.push({ id: row.id, name: row.name });
  }
  for (const row of topicRows) {
    result.get(row.contactId)?.topics.push({
      id: row.id,
      name: row.name,
      subscription: row.subscription as "opt_in" | "opt_out",
    });
  }
  return result;
}

async function resolveContactId(
  orgId: string,
  idOrEmail: string,
): Promise<string> {
  if (UUID_PATTERN.test(idOrEmail)) {
    const [row] = await db
      .select({ id: contacts.id })
      .from(contacts)
      .where(and(eq(contacts.id, idOrEmail), eq(contacts.orgId, orgId)))
      .limit(1);

    if (!row) {
      throw new SegmentError("CONTACT_NOT_FOUND");
    }

    return row.id;
  }

  const email = contactEmail(idOrEmail);

  if (!email) {
    throw new SegmentError("CONTACT_NOT_FOUND");
  }

  const [row] = await db
    .select({ id: contacts.id })
    .from(contacts)
    .where(
      and(
        eq(contacts.orgId, orgId),
        eq(contacts.email, email),
      ),
    )
    .orderBy(
      sql`${contacts.audienceId} is not null`,
      asc(contacts.createdAt),
      asc(contacts.id),
    )
    .limit(1);

  if (!row) {
    throw new SegmentError("CONTACT_NOT_FOUND");
  }

  return row.id;
}

async function requireSegmentsAndTopics(
  orgId: string,
  segmentIds: readonly string[],
  topicIds: readonly string[],
): Promise<void> {
  const uniqueSegmentIds = [...new Set(segmentIds.map((id) => id.toLowerCase()))];
  for (const segmentId of uniqueSegmentIds) {
    requireId(segmentId);
  }
  const uniqueTopicIds = [...new Set(topicIds.map((id) => id.toLowerCase()))];
  for (const topicId of uniqueTopicIds) {
    if (!UUID_PATTERN.test(topicId)) {
      throw new SegmentError("TOPIC_NOT_FOUND");
    }
  }
  if (uniqueSegmentIds.length === 0 && uniqueTopicIds.length === 0) return;

  const segmentsQuery = db
    .select({ id: segments.id })
    .from(segments)
    .where(
      and(
        eq(segments.orgId, orgId),
        inArray(segments.id, jsonValues(uniqueSegmentIds)),
      ),
    );
  const topicsQuery = db
    .select({ id: topics.id })
    .from(topics)
    .where(
      and(
        eq(topics.orgId, orgId),
        inArray(topics.id, jsonValues(uniqueTopicIds)),
      ),
    );

  if (uniqueSegmentIds.length > 0 && uniqueTopicIds.length > 0) {
    const [segmentRows, topicRows] = await db.batch([
      segmentsQuery,
      topicsQuery,
    ]);
    if (segmentRows.length !== uniqueSegmentIds.length) {
      throw new SegmentError("SEGMENT_NOT_FOUND");
    }
    if (topicRows.length !== uniqueTopicIds.length) {
      throw new SegmentError("TOPIC_NOT_FOUND");
    }
    return;
  }

  if (uniqueSegmentIds.length > 0) {
    const segmentRows = await segmentsQuery;
    if (segmentRows.length !== uniqueSegmentIds.length) {
      throw new SegmentError("SEGMENT_NOT_FOUND");
    }
    return;
  }

  const topicRows = await topicsQuery;
  if (topicRows.length !== uniqueTopicIds.length) {
    throw new SegmentError("TOPIC_NOT_FOUND");
  }
}

async function requireSegments(
  orgId: string,
  segmentIds: readonly string[],
): Promise<void> {
  await requireSegmentsAndTopics(orgId, segmentIds, []);
}

async function requireTopics(
  orgId: string,
  topicIds: readonly string[],
): Promise<void> {
  await requireSegmentsAndTopics(orgId, [], topicIds);
}

async function requireSegment(
  orgId: string,
  segmentId: string,
): Promise<void> {
  await requireSegments(orgId, [segmentId]);
}

async function requireTopic(
  orgId: string,
  topicId: string,
): Promise<{ defaultSubscription: "opt_in" | "opt_out" }> {
  if (!UUID_PATTERN.test(topicId)) {
    throw new SegmentError("TOPIC_NOT_FOUND");
  }
  const [row] = await db
    .select({ defaultSubscription: topics.defaultSubscription })
    .from(topics)
    .where(and(eq(topics.id, topicId), eq(topics.orgId, orgId)))
    .limit(1);

  if (!row) {
    throw new SegmentError("TOPIC_NOT_FOUND");
  }

  return {
    defaultSubscription: row.defaultSubscription as "opt_in" | "opt_out",
  };
}

/**
 * Link contacts to a segment. The segment and contacts are re-checked inside
 * the statement, so a concurrent delete turns it into a no-op instead of a
 * foreign-key failure or a cross-organisation link.
 */
function attachSegmentStatements(
  orgId: string,
  contactIds: string[],
  segmentId: string,
  now: Date,
  onlyIf?: SQL,
): BatchStatement[] {
  if (contactIds.length === 0) return [];
  return jsonChunks(contactIds).map((chunk) =>
    db.run(sql`
      insert into ${contactSegments} (contact_id, segment_id, created_at)
      select ${contacts.id}, ${segments.id}, ${now.getTime()}
      from ${contacts} join ${segments} on ${segments.orgId} = ${contacts.orgId}
      where ${eq(segments.id, segmentId)} and ${segments.orgId} = ${orgId}
        and ${inArray(contacts.id, sql`(select value from json_each(${chunk}))`)}
        ${onlyIf ? sql`and ${onlyIf}` : sql``}
      on conflict (contact_id, segment_id) do nothing
    `),
  );
}

function attachTopicStatements(
  orgId: string,
  contactIds: string[],
  ref: { id: string; subscription: "opt_in" | "opt_out" },
  now: Date,
  onlyIf?: SQL,
): BatchStatement[] {
  if (contactIds.length === 0) return [];
  return jsonChunks(contactIds).map((chunk) =>
    db.run(sql`
      insert into ${contactTopics} (contact_id, topic_id, subscription, created_at, updated_at)
      select ${contacts.id}, ${topics.id}, ${ref.subscription}, ${now.getTime()}, ${now.getTime()}
      from ${contacts} join ${topics} on ${topics.orgId} = ${contacts.orgId}
      where ${topics.id} = ${ref.id} and ${topics.orgId} = ${orgId}
        and ${inArray(contacts.id, sql`(select value from json_each(${chunk}))`)}
        ${onlyIf ? sql`and ${onlyIf}` : sql``}
      on conflict (contact_id, topic_id) do update
        set subscription = excluded.subscription, updated_at = excluded.updated_at
    `),
  );
}

function attachStatements(
  orgId: string,
  contactIds: string[],
  segmentRefs: { id: string }[],
  topicRefs: { id: string; subscription: "opt_in" | "opt_out" }[],
  now: Date,
  onlyIf?: SQL,
): BatchStatement[] {
  if (contactIds.length === 0) return [];
  return [
    ...segmentRefs.flatMap((segment) =>
      attachSegmentStatements(orgId, contactIds, segment.id, now, onlyIf),
    ),
    ...topicRefs.flatMap((ref) =>
      attachTopicStatements(orgId, contactIds, ref, now, onlyIf),
    ),
  ];
}

export async function createSegment(input: {
  actorUserId: string;
  orgId: string;
  payload: unknown;
}): Promise<SegmentRecord> {
  let definition: ReturnType<typeof parseCreateSegmentInput>;
  try {
    definition = parseCreateSegmentInput(input.payload);
  } catch (error) {
    await requireOrganizationPermission({
      ...input,
      permission: "segments.manage",
    });
    throw error;
  }

  const id = crypto.randomUUID();
  const now = new Date();
  const actorCanManage = actorHasSegmentPermission(input, "segments.manage");

  try {
    const [[membership], , [created]] = await db.batch([
      segmentMembershipQuery(input),
      db.run(sql`
        insert into ${segments}
          (id, org_id, name, created_at, updated_at)
        select ${id}, ${input.orgId}, ${definition.name}, ${now.getTime()}, ${now.getTime()}
        where ${actorCanManage}
      `),
      db
        .select(segmentSelection)
        .from(segments)
        .where(eq(segments.id, id))
        .limit(1),
    ]);
    assertSegmentPermission(membership, "segments.manage");

    if (!created) {
      throw new SegmentError("SEGMENT_NOT_FOUND");
    }

    return toSegmentRecord(created, 0);
  } catch (error) {
    if (isUniqueViolation(error)) {
      throw new SegmentError("SEGMENT_EXISTS");
    }

    throw error;
  }
}

export async function listSegments(input: {
  actorUserId: string;
  orgId: string;
}): Promise<SegmentRecord[]> {
  const [[membership], rows] = await db.batch([
    segmentMembershipQuery(input),
    db
      .select({
        ...segmentSelection,
        contactCount: sql<number>`count(${contactSegments.contactId})`,
      })
      .from(segments)
      .leftJoin(contactSegments, eq(contactSegments.segmentId, segments.id))
      .where(eq(segments.orgId, input.orgId))
      .groupBy(
        segments.id,
        segments.name,
        segments.createdAt,
        segments.updatedAt,
      )
      .orderBy(byName(segments.name), asc(segments.id)),
  ]);
  assertSegmentPermission(membership, "segments.read");

  return rows.map(({ contactCount, ...row }) =>
    toSegmentRecord(row, Number(contactCount ?? 0)),
  );
}

export async function getSegment(input: {
  actorUserId: string;
  orgId: string;
  segmentId: string;
}): Promise<SegmentRecord> {
  if (!UUID_PATTERN.test(input.segmentId)) {
    await requireOrganizationPermission({
      ...input,
      permission: "segments.read",
    });
    throw new SegmentError("SEGMENT_NOT_FOUND");
  }

  const [[membership], [row], [countRow]] = await db.batch([
    segmentMembershipQuery(input),
    db
      .select(segmentSelection)
      .from(segments)
      .where(
        and(eq(segments.id, input.segmentId), eq(segments.orgId, input.orgId)),
      )
      .limit(1),
    segmentContactCountQuery(input.segmentId),
  ]);
  assertSegmentPermission(membership, "segments.read");

  if (!row) {
    throw new SegmentError("SEGMENT_NOT_FOUND");
  }

  return toSegmentRecord(row, Number(countRow?.total ?? 0));
}

export async function updateSegment(input: {
  actorUserId: string;
  orgId: string;
  payload: unknown;
  segmentId: string;
}): Promise<SegmentRecord> {
  if (!UUID_PATTERN.test(input.segmentId)) {
    await requireOrganizationPermission({
      ...input,
      permission: "segments.manage",
    });
    throw new SegmentError("SEGMENT_NOT_FOUND");
  }
  let definition: ReturnType<typeof parseUpdateSegmentInput>;
  try {
    definition = parseUpdateSegmentInput(input.payload);
  } catch (error) {
    await requireOrganizationPermission({
      ...input,
      permission: "segments.manage",
    });
    throw error;
  }

  try {
    const [[membership], [updated], [countRow]] = await db.batch([
      segmentMembershipQuery(input),
      db
        .update(segments)
        .set({ name: definition.name, updatedAt: new Date() })
        .where(
          and(
            eq(segments.id, input.segmentId),
            eq(segments.orgId, input.orgId),
            actorHasSegmentPermission(input, "segments.manage"),
          ),
        )
        .returning(segmentSelection),
      segmentContactCountQuery(input.segmentId),
    ]);
    assertSegmentPermission(membership, "segments.manage");

    if (!updated) {
      throw new SegmentError("SEGMENT_NOT_FOUND");
    }

    return toSegmentRecord(updated, Number(countRow?.total ?? 0));
  } catch (error) {
    if (isUniqueViolation(error)) {
      throw new SegmentError("SEGMENT_EXISTS");
    }

    throw error;
  }
}

export async function deleteSegment(input: {
  actorUserId: string;
  orgId: string;
  segmentId: string;
}): Promise<void> {
  if (!UUID_PATTERN.test(input.segmentId)) {
    await requireOrganizationPermission({
      ...input,
      permission: "segments.delete",
    });
    throw new SegmentError("SEGMENT_NOT_FOUND");
  }

  const [[membership], deleted] = await db.batch([
    segmentMembershipQuery(input),
    db
      .delete(segments)
      .where(
        and(
          eq(segments.id, input.segmentId),
          eq(segments.orgId, input.orgId),
          actorHasSegmentPermission(input, "segments.delete"),
        ),
      )
      .returning({ id: segments.id }),
  ]);
  assertSegmentPermission(membership, "segments.delete");

  if (deleted.length !== 1) {
    throw new SegmentError("SEGMENT_NOT_FOUND");
  }
}

export async function createTopic(input: {
  actorUserId: string;
  orgId: string;
  payload: unknown;
}): Promise<TopicRecord> {
  let definition: ReturnType<typeof parseCreateTopicInput>;
  try {
    definition = parseCreateTopicInput(input.payload);
  } catch (error) {
    await requireOrganizationPermission({
      ...input,
      permission: "topics.manage",
    });
    throw error;
  }

  const id = crypto.randomUUID();
  const now = new Date();
  const actorCanManage = actorHasSegmentPermission(input, "topics.manage");

  try {
    const [[membership], , [created]] = await db.batch([
      segmentMembershipQuery(input),
      db.run(sql`
        insert into ${topics}
          (id, org_id, name, default_subscription, description, visibility, created_at, updated_at)
        select ${id}, ${input.orgId}, ${definition.name}, ${definition.defaultSubscription},
               ${definition.description}, ${definition.visibility},
               ${now.getTime()}, ${now.getTime()}
        where ${actorCanManage}
      `),
      db
        .select(topicSelection)
        .from(topics)
        .where(eq(topics.id, id))
        .limit(1),
    ]);
    assertSegmentPermission(membership, "topics.manage");

    if (!created) {
      throw new SegmentError("TOPIC_NOT_FOUND");
    }

    return toTopicRecord(created);
  } catch (error) {
    if (isUniqueViolation(error)) {
      throw new SegmentError("TOPIC_EXISTS");
    }

    throw error;
  }
}

export async function listTopics(input: {
  actorUserId: string;
  orgId: string;
}): Promise<TopicRecord[]> {
  const [[membership], rows] = await db.batch([
    segmentMembershipQuery(input),
    db
      .select(topicSelection)
      .from(topics)
      .where(eq(topics.orgId, input.orgId))
      .orderBy(byName(topics.name), asc(topics.id)),
  ]);
  assertSegmentPermission(membership, "topics.read");

  return rows.map(toTopicRecord);
}

export async function getTopic(input: {
  actorUserId: string;
  orgId: string;
  topicId: string;
}): Promise<TopicRecord> {
  if (!UUID_PATTERN.test(input.topicId)) {
    await requireOrganizationPermission({ ...input, permission: "topics.read" });
    throw new SegmentError("TOPIC_NOT_FOUND");
  }

  const [[membership], [row]] = await db.batch([
    segmentMembershipQuery(input),
    db
      .select(topicSelection)
      .from(topics)
      .where(and(eq(topics.id, input.topicId), eq(topics.orgId, input.orgId)))
      .limit(1),
  ]);
  assertSegmentPermission(membership, "topics.read");

  if (!row) {
    throw new SegmentError("TOPIC_NOT_FOUND");
  }

  return toTopicRecord(row);
}

export async function updateTopic(input: {
  actorUserId: string;
  orgId: string;
  payload: unknown;
  topicId: string;
}): Promise<TopicRecord> {
  if (!UUID_PATTERN.test(input.topicId)) {
    await requireOrganizationPermission({
      ...input,
      permission: "topics.manage",
    });
    throw new SegmentError("TOPIC_NOT_FOUND");
  }
  let definition: ReturnType<typeof parseUpdateTopicInput>;
  try {
    definition = parseUpdateTopicInput(input.payload);
  } catch (error) {
    await requireOrganizationPermission({
      ...input,
      permission: "topics.manage",
    });
    throw error;
  }

  try {
    const [[membership], [updated]] = await db.batch([
      segmentMembershipQuery(input),
      db
        .update(topics)
        .set({ ...definition, updatedAt: new Date() })
        .where(
          and(
            eq(topics.id, input.topicId),
            eq(topics.orgId, input.orgId),
            actorHasSegmentPermission(input, "topics.manage"),
          ),
        )
        .returning(topicSelection),
    ]);
    assertSegmentPermission(membership, "topics.manage");

    if (!updated) {
      throw new SegmentError("TOPIC_NOT_FOUND");
    }

    return toTopicRecord(updated);
  } catch (error) {
    if (isUniqueViolation(error)) {
      throw new SegmentError("TOPIC_EXISTS");
    }

    throw error;
  }
}

export async function deleteTopic(input: {
  actorUserId: string;
  orgId: string;
  topicId: string;
}): Promise<void> {
  if (!UUID_PATTERN.test(input.topicId)) {
    await requireOrganizationPermission({
      ...input,
      permission: "topics.delete",
    });
    throw new SegmentError("TOPIC_NOT_FOUND");
  }

  const [[membership], deleted] = await db.batch([
    segmentMembershipQuery(input),
    db
      .delete(topics)
      .where(
        and(
          eq(topics.id, input.topicId),
          eq(topics.orgId, input.orgId),
          actorHasSegmentPermission(input, "topics.delete"),
        ),
      )
      .returning({ id: topics.id }),
  ]);
  assertSegmentPermission(membership, "topics.delete");

  if (deleted.length !== 1) {
    throw new SegmentError("TOPIC_NOT_FOUND");
  }
}

export async function createContactProperty(input: {
  actorUserId: string;
  orgId: string;
  payload: unknown;
}): Promise<ContactPropertyRecord> {
  let definition: ReturnType<typeof parseCreateContactPropertyInput>;
  try {
    definition = parseCreateContactPropertyInput(input.payload);
  } catch (error) {
    await requireOrganizationPermission({
      ...input,
      permission: "contactProperties.manage",
    });
    throw error;
  }

  const id = crypto.randomUUID();
  const now = new Date();
  const actorCanManage = actorHasSegmentPermission(
    input,
    "contactProperties.manage",
  );

  try {
    const [[membership], , [created]] = await db.batch([
      segmentMembershipQuery(input),
      db.run(sql`
        insert into ${contactProperties}
          (id, org_id, key, type, fallback_value, created_at, updated_at)
        select ${id}, ${input.orgId}, ${definition.key}, ${definition.type},
               ${definition.fallbackValue}, ${now.getTime()}, ${now.getTime()}
        where ${actorCanManage}
      `),
      db
        .select(propertySelection)
        .from(contactProperties)
        .where(eq(contactProperties.id, id))
        .limit(1),
    ]);
    assertSegmentPermission(membership, "contactProperties.manage");

    if (!created) {
      throw new SegmentError("CONTACT_PROPERTY_NOT_FOUND");
    }

    return toPropertyRecord(created);
  } catch (error) {
    if (isUniqueViolation(error)) {
      throw new SegmentError("CONTACT_PROPERTY_EXISTS");
    }

    throw error;
  }
}

export async function listContactProperties(input: {
  actorUserId: string;
  orgId: string;
}): Promise<ContactPropertyRecord[]> {
  const [[membership], rows] = await db.batch([
    segmentMembershipQuery(input),
    db
      .select(propertySelection)
      .from(contactProperties)
      .where(eq(contactProperties.orgId, input.orgId))
      .orderBy(byName(contactProperties.key), asc(contactProperties.id)),
  ]);
  assertSegmentPermission(membership, "contactProperties.read");

  return rows.map(toPropertyRecord);
}

export async function getContactProperty(input: {
  actorUserId: string;
  orgId: string;
  propertyId: string;
}): Promise<ContactPropertyRecord> {
  if (!UUID_PATTERN.test(input.propertyId)) {
    await requireOrganizationPermission({
      ...input,
      permission: "contactProperties.read",
    });
    throw new SegmentError("CONTACT_PROPERTY_NOT_FOUND");
  }

  const [[membership], [row]] = await db.batch([
    segmentMembershipQuery(input),
    db
      .select(propertySelection)
      .from(contactProperties)
      .where(
        and(
          eq(contactProperties.id, input.propertyId),
          eq(contactProperties.orgId, input.orgId),
        ),
      )
      .limit(1),
  ]);
  assertSegmentPermission(membership, "contactProperties.read");

  if (!row) {
    throw new SegmentError("CONTACT_PROPERTY_NOT_FOUND");
  }

  return toPropertyRecord(row);
}

export async function updateContactProperty(input: {
  actorUserId: string;
  orgId: string;
  payload: unknown;
  propertyId: string;
}): Promise<ContactPropertyRecord> {
  if (!UUID_PATTERN.test(input.propertyId)) {
    await requireOrganizationPermission({
      ...input,
      permission: "contactProperties.manage",
    });
    throw new SegmentError("CONTACT_PROPERTY_NOT_FOUND");
  }

  const [[membership], [existing]] = await db.batch([
    segmentMembershipQuery(input),
    db
      .select({ type: contactProperties.type })
      .from(contactProperties)
      .where(
        and(
          eq(contactProperties.id, input.propertyId),
          eq(contactProperties.orgId, input.orgId),
        ),
      )
      .limit(1),
  ]);
  assertSegmentPermission(membership, "contactProperties.manage");

  if (!existing) {
    throw new SegmentError("CONTACT_PROPERTY_NOT_FOUND");
  }

  const definition = parseUpdateContactPropertyInput(
    input.payload,
    existing.type as "string" | "number",
  );
  const [[writeMembership], [updated]] = await db.batch([
    segmentMembershipQuery(input),
    db
      .update(contactProperties)
      .set({ fallbackValue: definition.fallbackValue, updatedAt: new Date() })
      .where(
        and(
          eq(contactProperties.id, input.propertyId),
          eq(contactProperties.orgId, input.orgId),
          eq(contactProperties.type, existing.type),
          actorHasSegmentPermission(input, "contactProperties.manage"),
        ),
      )
      .returning(propertySelection),
  ]);
  assertSegmentPermission(writeMembership, "contactProperties.manage");

  if (!updated) {
    throw new SegmentError("CONTACT_PROPERTY_NOT_FOUND");
  }

  return toPropertyRecord(updated);
}

export async function deleteContactProperty(input: {
  actorUserId: string;
  orgId: string;
  propertyId: string;
}): Promise<void> {
  if (!UUID_PATTERN.test(input.propertyId)) {
    await requireOrganizationPermission({
      ...input,
      permission: "contactProperties.delete",
    });
    throw new SegmentError("CONTACT_PROPERTY_NOT_FOUND");
  }

  const [[membership], deleted] = await db.batch([
    segmentMembershipQuery(input),
    db
      .delete(contactProperties)
      .where(
        and(
          eq(contactProperties.id, input.propertyId),
          eq(contactProperties.orgId, input.orgId),
          actorHasSegmentPermission(input, "contactProperties.delete"),
        ),
      )
      .returning({ id: contactProperties.id }),
  ]);
  assertSegmentPermission(membership, "contactProperties.delete");

  if (deleted.length !== 1) {
    throw new SegmentError("CONTACT_PROPERTY_NOT_FOUND");
  }
}

export async function createTopLevelContact(input: {
  actorUserId: string;
  now?: Date;
  orgId: string;
  payload: unknown;
}): Promise<SegmentContactRecord> {
  await requireOrganizationPermission({
    ...input,
    permission: "audiences.manage",
  });
  const definition = parseTopLevelCreateContactInput(input.payload);
  const now = input.now ?? new Date();

  const uniqueSegmentRefs = [
    ...new Map(definition.segments.map((segment) => [segment.id, segment])).values(),
  ];
  const uniqueTopicRefs = [
    ...new Map(definition.topics.map((topic) => [topic.id, topic])).values(),
  ];

  await requireSegmentsAndTopics(
    input.orgId,
    uniqueSegmentRefs.map((segment) => segment.id),
    uniqueTopicRefs.map((topic) => topic.id),
  );

  try {
    const contactId = crypto.randomUUID();
    const actorCanManage = actorHasSegmentPermission(input, "audiences.manage");
    const attachments = attachStatements(
      input.orgId,
      [contactId],
      uniqueSegmentRefs,
      uniqueTopicRefs,
      now,
      actorCanManage,
    );
    // Membership check, contact insert, unsubscribe state, segment/topic links,
    // and readback commit in one atomic batch.
    const writeBatch: BatchStatement[] = [
      segmentMembershipQuery(input),
      db.run(sql`
        insert into ${contacts}
          (id, org_id, audience_id, email, name, first_name, last_name, properties, unsubscribed_at, created_at, updated_at)
        select ${contactId}, ${input.orgId}, null, ${definition.email}, null,
               ${definition.firstName}, ${definition.lastName},
               ${JSON.stringify(definition.properties)},
               ${definition.unsubscribed ? now.getTime() : null},
               ${now.getTime()}, ${now.getTime()}
        where ${actorCanManage}
      `),
      db
        .update(contacts)
        .set({ unsubscribedAt: now })
        .where(
          and(
            eq(contacts.id, contactId),
            isNull(contacts.unsubscribedAt),
            actorCanManage,
            sql`exists (select 1 from ${emailSuppressions} where ${emailSuppressions.orgId} = ${input.orgId} and ${emailSuppressions.email} = ${definition.email} and ${emailSuppressions.reason} = 'unsubscribed')`,
          ),
        ),
      ...attachments,
      db
        .select(contactSelection)
        .from(contacts)
        .where(and(eq(contacts.id, contactId), eq(contacts.orgId, input.orgId)))
        .limit(1),
      db
        .select({ id: segments.id, name: segments.name })
        .from(contactSegments)
        .innerJoin(segments, eq(segments.id, contactSegments.segmentId))
        .where(
          and(
            eq(contactSegments.contactId, contactId),
            eq(segments.orgId, input.orgId),
          ),
        )
        .orderBy(byName(segments.name), asc(segments.id)),
      db
        .select({
          id: topics.id,
          name: topics.name,
          subscription: contactTopics.subscription,
        })
        .from(contactTopics)
        .innerJoin(topics, eq(topics.id, contactTopics.topicId))
        .where(
          and(
            eq(contactTopics.contactId, contactId),
            eq(topics.orgId, input.orgId),
          ),
        )
        .orderBy(byName(topics.name), asc(topics.id)),
    ];
    const results = await db.batch(
      writeBatch as [BatchStatement, ...BatchStatement[]],
    );
    const [writeMembership] = results[0] as Array<{ role: string }>;
    assertSegmentPermission(writeMembership, "audiences.manage");
    const [row] = results[results.length - 3] as Array<
      Omit<SegmentContactRecord, "segments" | "topics">
    >;
    const segmentRows = results[results.length - 2] as Array<{
      id: string;
      name: string;
    }>;
    const topicRows = results[results.length - 1] as Array<{
      id: string;
      name: string;
      subscription: string;
    }>;
    if (!row) {
      throw new SegmentError("CONTACT_NOT_FOUND");
    }

    return {
      ...row,
      segments: segmentRows.map((entry) => ({ id: entry.id, name: entry.name })),
      topics: topicRows.map((entry) => ({
        id: entry.id,
        name: entry.name,
        subscription: entry.subscription as "opt_in" | "opt_out",
      })),
    };
  } catch (error) {
    if (isUniqueViolation(error)) {
      throw new SegmentError("CONTACT_EXISTS");
    }

    throw error;
  }
}

export async function listTopLevelContacts(input: {
  actorUserId: string;
  /** The ID of the last contact already received. */
  after?: string | null;
  limit?: number;
  orgId: string;
  segmentId?: string | null;
}): Promise<SegmentContactRecord[]> {
  const limit = input.limit ?? 100;
  // Giving fewer than asked for would look like the last page.
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw new SegmentError("VALIDATION_ERROR", [
      { field: "limit", message: "Must be a whole number from 1 to 100." },
    ]);
  }

  if (input.segmentId && !UUID_PATTERN.test(input.segmentId)) {
    await requireOrganizationPermission({
      ...input,
      permission: "audiences.read",
    });
    throw new SegmentError("SEGMENT_NOT_FOUND");
  }

  let start: SQL | undefined;
  if (input.after) {
    const [[membership], [last]] = await db.batch([
      segmentMembershipQuery(input),
      db
        .select({ email: contacts.email, id: contacts.id })
        .from(contacts)
        .where(and(eq(contacts.id, input.after), eq(contacts.orgId, input.orgId)))
        .limit(1),
    ]);
    assertSegmentPermission(membership, "audiences.read");
    if (!last) {
      throw new SegmentError("VALIDATION_ERROR", [
        { field: "after", message: "Use the ID of the last contact you received." },
      ]);
    }
    start = sql`(${contacts.email}, ${contacts.id}) > (${last.email}, ${last.id})`;
  }

  const rowsQuery = input.segmentId
    ? db
        .select(contactSelection)
        .from(contacts)
        .innerJoin(
          contactSegments,
          eq(contactSegments.contactId, contacts.id),
        )
        .where(
          and(
            eq(contacts.orgId, input.orgId),
            eq(contactSegments.segmentId, input.segmentId),
            start,
          ),
        )
        .orderBy(asc(contacts.email), asc(contacts.id))
        .limit(limit)
    : db
        .select(contactSelection)
        .from(contacts)
        .where(and(eq(contacts.orgId, input.orgId), start))
        .orderBy(asc(contacts.email), asc(contacts.id))
        .limit(limit);

  const [[membership], rows] = await db.batch([
    segmentMembershipQuery(input),
    rowsQuery,
  ]);
  assertSegmentPermission(membership, "audiences.read");

  const memberships = await membershipsForContacts(
    rows.map((row) => row.id),
    input.orgId,
  );
  return rows.map((row) => ({
    ...row,
    ...(memberships.get(row.id) ?? { segments: [], topics: [] }),
  }));
}

export async function getTopLevelContact(input: {
  actorUserId: string;
  contactId: string;
  orgId: string;
}): Promise<SegmentContactRecord> {
  if (UUID_PATTERN.test(input.contactId)) {
    const [[membership], [row], segmentRows, topicRows] = await db.batch([
      segmentMembershipQuery(input),
      db
        .select(contactSelection)
        .from(contacts)
        .where(
          and(eq(contacts.id, input.contactId), eq(contacts.orgId, input.orgId)),
        )
        .limit(1),
      db
        .select({ id: segments.id, name: segments.name })
        .from(contactSegments)
        .innerJoin(segments, eq(segments.id, contactSegments.segmentId))
        .where(
          and(
            eq(contactSegments.contactId, input.contactId),
            eq(segments.orgId, input.orgId),
          ),
        )
        .orderBy(byName(segments.name), asc(segments.id)),
      db
        .select({
          id: topics.id,
          name: topics.name,
          subscription: contactTopics.subscription,
        })
        .from(contactTopics)
        .innerJoin(topics, eq(topics.id, contactTopics.topicId))
        .where(
          and(
            eq(contactTopics.contactId, input.contactId),
            eq(topics.orgId, input.orgId),
          ),
        )
        .orderBy(byName(topics.name), asc(topics.id)),
    ]);
    assertSegmentPermission(membership, "audiences.read");
    if (!row) {
      throw new SegmentError("CONTACT_NOT_FOUND");
    }
    return {
      ...row,
      segments: segmentRows.map((entry) => ({ id: entry.id, name: entry.name })),
      topics: topicRows.map((entry) => ({
        id: entry.id,
        name: entry.name,
        subscription: entry.subscription as "opt_in" | "opt_out",
      })),
    };
  }

  const email = contactEmail(input.contactId);
  if (!email) {
    await requireOrganizationPermission({
      ...input,
      permission: "audiences.read",
    });
    throw new SegmentError("CONTACT_NOT_FOUND");
  }

  const [[membership], [row]] = await db.batch([
    segmentMembershipQuery(input),
    db
      .select(contactSelection)
      .from(contacts)
      .where(
        and(
          eq(contacts.orgId, input.orgId),
          eq(contacts.email, email),
        ),
      )
      .orderBy(
        sql`${contacts.audienceId} is not null`,
        asc(contacts.createdAt),
        asc(contacts.id),
      )
      .limit(1),
  ]);
  assertSegmentPermission(membership, "audiences.read");
  if (!row) {
    throw new SegmentError("CONTACT_NOT_FOUND");
  }
  const memberships = await membershipsForContacts([row.id], input.orgId);
  return {
    ...row,
    ...(memberships.get(row.id) ?? { segments: [], topics: [] }),
  };
}

/**
 * Somebody named by address may exist only as copies in several audiences, and
 * broadcasts look at the copy of the audience they go to. The setting is about
 * the person, so it goes on every copy. With a contact of the organisation's own
 * there is no need: that one is looked at for every audience.
 */
function setCopiesUnsubscribed(input: {
  actorCanManage: SQL;
  /** Null, like `unsubscribed` left out, changes nothing. */
  address: string | null;
  now: Date;
  orgId: string;
  unsubscribed: boolean | undefined;
}) {
  const { orgId, unsubscribed } = input;
  const address = input.address ?? "";
  const own = alias(contacts, "own_contact");
  const optedOutByLink = db
    .select({ id: emailSuppressions.id })
    .from(emailSuppressions)
    .where(
      and(
        eq(emailSuppressions.orgId, orgId),
        eq(emailSuppressions.email, address),
        eq(emailSuppressions.reason, "unsubscribed"),
      ),
    );
  return db
    .update(contacts)
    .set({
      unsubscribedAt: unsubscribed
        ? sql`coalesce(${contacts.unsubscribedAt}, ${input.now.getTime()})`
        : null,
      updatedAt: input.now,
    })
    .where(
      and(
        eq(contacts.orgId, orgId),
        eq(contacts.email, address),
        input.actorCanManage,
        unsubscribed === undefined ? sql`0` : undefined,
        notExists(
          db
            .select({ id: own.id })
            .from(own)
            .where(and(eq(own.orgId, orgId), eq(own.email, address), isNull(own.audienceId))),
        ),
        unsubscribed ? undefined : notExists(optedOutByLink),
      ),
    );
}

/**
 * An opted-out contact of the organisation's own speaks for its address in every
 * audience. Once it has another address, the copies with the old one are on their
 * own, so they are marked first.
 */
function keepOldAddressUnsubscribed(input: {
  actorCanManage: SQL;
  contactId: string;
  /** The new address, if it gets one. */
  email: string | undefined;
  now: Date;
  orgId: string;
  unsubscribed: boolean | undefined;
}) {
  const own = alias(contacts, "own_contact");
  return db
    .update(contacts)
    .set({ unsubscribedAt: input.now, updatedAt: input.now })
    .where(
      and(
        eq(contacts.orgId, input.orgId),
        isNull(contacts.unsubscribedAt),
        input.actorCanManage,
        input.email === undefined || input.unsubscribed === false
          ? sql`0`
          : ne(contacts.email, input.email),
        inArray(
          contacts.email,
          db
            .select({ email: own.email })
            .from(own)
            .where(
              and(
                eq(own.id, input.contactId),
                eq(own.orgId, input.orgId),
                isNull(own.audienceId),
                input.unsubscribed ? undefined : isNotNull(own.unsubscribedAt),
              ),
            ),
        ),
      ),
    );
}

export async function updateTopLevelContact(input: {
  actorUserId: string;
  contactId: string;
  now?: Date;
  orgId: string;
  payload: unknown;
}): Promise<SegmentContactRecord> {
  await requireOrganizationPermission({
    ...input,
    permission: "audiences.manage",
  });
  const definition = parseTopLevelUpdateContactInput(input.payload);
  const id = await resolveContactId(input.orgId, input.contactId);
  const now = input.now ?? new Date();

  const actorCanManage = actorHasSegmentPermission(input, "audiences.manage");

  try {
    const updateValues = {
      ...(definition.email !== undefined ? { email: definition.email } : {}),
      ...(definition.firstName !== undefined
        ? { firstName: definition.firstName }
        : {}),
      ...(definition.lastName !== undefined
        ? { lastName: definition.lastName }
        : {}),
      ...(definition.properties !== undefined
        ? { properties: definition.properties }
        : {}),
      ...(definition.unsubscribed !== undefined
        ? {
            unsubscribedAt: definition.unsubscribed
              ? sql`coalesce(${contacts.unsubscribedAt}, ${now.getTime()})`
              : null,
          }
        : {}),
      updatedAt: now,
    };

    const contactSegmentsQuery = db
      .select({ id: segments.id, name: segments.name })
      .from(contactSegments)
      .innerJoin(segments, eq(segments.id, contactSegments.segmentId))
      .where(
        and(eq(contactSegments.contactId, id), eq(segments.orgId, input.orgId)),
      )
      .orderBy(byName(segments.name), asc(segments.id));
    const contactTopicsQuery = db
      .select({
        id: topics.id,
        name: topics.name,
        subscription: contactTopics.subscription,
      })
      .from(contactTopics)
      .innerJoin(topics, eq(topics.id, contactTopics.topicId))
      .where(and(eq(contactTopics.contactId, id), eq(topics.orgId, input.orgId)))
      .orderBy(byName(topics.name), asc(topics.id));

    // Before the change itself, which may give the contact another address.
    const copies = setCopiesUnsubscribed({
      actorCanManage,
      address: UUID_PATTERN.test(input.contactId) ? null : contactEmail(input.contactId),
      now,
      orgId: input.orgId,
      unsubscribed: definition.unsubscribed,
    });

    if (definition.email !== undefined || definition.unsubscribed === false) {
      const [[writeMembership], , , updatedRows, suppressedRows, segmentRows, topicRows] =
        await db.batch([
          segmentMembershipQuery(input),
          copies,
          keepOldAddressUnsubscribed({
            actorCanManage,
            contactId: id,
            email: definition.email,
            now,
            orgId: input.orgId,
            unsubscribed: definition.unsubscribed,
          }),
          db
            .update(contacts)
            .set(updateValues)
            .where(
              and(
                eq(contacts.id, id),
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
                eq(contacts.id, id),
                eq(contacts.orgId, input.orgId),
                actorCanManage,
                sql`exists (select 1 from ${emailSuppressions} where ${emailSuppressions.orgId} = ${input.orgId} and ${emailSuppressions.email} = ${contacts.email} and ${emailSuppressions.reason} = 'unsubscribed')`,
              ),
            )
            .returning(contactSelection),
          contactSegmentsQuery,
          contactTopicsQuery,
        ]);
      assertSegmentPermission(writeMembership, "audiences.manage");
      const updated = suppressedRows[0] ?? updatedRows[0];
      if (!updated) {
        throw new SegmentError("CONTACT_NOT_FOUND");
      }

      return {
        ...updated,
        segments: segmentRows.map((entry) => ({ id: entry.id, name: entry.name })),
        topics: topicRows.map((entry) => ({
          id: entry.id,
          name: entry.name,
          subscription: entry.subscription as "opt_in" | "opt_out",
        })),
      };
    }

    const [[writeMembership], , [updated], segmentRows, topicRows] = await db.batch([
      segmentMembershipQuery(input),
      copies,
      db
        .update(contacts)
        .set(updateValues)
        .where(
          and(
            eq(contacts.id, id),
            eq(contacts.orgId, input.orgId),
            actorCanManage,
          ),
        )
        .returning(contactSelection),
      contactSegmentsQuery,
      contactTopicsQuery,
    ]);
    assertSegmentPermission(writeMembership, "audiences.manage");

    if (!updated) {
      throw new SegmentError("CONTACT_NOT_FOUND");
    }

    return {
      ...updated,
      segments: segmentRows.map((entry) => ({ id: entry.id, name: entry.name })),
      topics: topicRows.map((entry) => ({
        id: entry.id,
        name: entry.name,
        subscription: entry.subscription as "opt_in" | "opt_out",
      })),
    };
  } catch (error) {
    if (isUniqueViolation(error)) {
      throw new SegmentError("CONTACT_EXISTS");
    }

    throw error;
  }
}

/** Delete one contact by UUID or address, and return its UUID. */
export async function deleteTopLevelContact(input: {
  actorUserId: string;
  contactId: string;
  orgId: string;
}): Promise<string> {
  let id = input.contactId;
  if (!UUID_PATTERN.test(id)) {
    await requireOrganizationPermission({ ...input, permission: "audiences.delete" });
    id = await resolveContactId(input.orgId, input.contactId);
  }
  const contact = and(
    eq(contacts.id, id),
    eq(contacts.orgId, input.orgId),
    actorHasSegmentPermission(input, "audiences.delete"),
  );
  const [[membership], , , deleted] = await db.batch([
    segmentMembershipQuery(input),
    ...suppressBeforeDeleting(contact),
    db.delete(contacts).where(contact).returning({ id: contacts.id }),
  ]);
  assertSegmentPermission(membership, "audiences.delete");
  if (deleted.length !== 1) {
    throw new SegmentError("CONTACT_NOT_FOUND");
  }
  return id;
}

export async function addContactToSegment(input: {
  actorUserId: string;
  contactId: string;
  orgId: string;
  segmentId: string;
}): Promise<SegmentContactRecord> {
  await requireOrganizationPermission({
    ...input,
    permission: "audiences.manage",
  });
  const id = await resolveContactId(input.orgId, input.contactId);

  await requireSegment(input.orgId, input.segmentId);
  const actorCanManage = actorHasSegmentPermission(input, "audiences.manage");
  const writeBatch: BatchStatement[] = [
    segmentMembershipQuery(input),
    ...attachSegmentStatements(
      input.orgId,
      [id],
      input.segmentId,
      new Date(),
      actorCanManage,
    ),
    db
      .select(contactSelection)
      .from(contacts)
      .where(and(eq(contacts.id, id), eq(contacts.orgId, input.orgId)))
      .limit(1),
    db
      .select({ id: segments.id, name: segments.name })
      .from(contactSegments)
      .innerJoin(segments, eq(segments.id, contactSegments.segmentId))
      .where(
        and(eq(contactSegments.contactId, id), eq(segments.orgId, input.orgId)),
      )
      .orderBy(byName(segments.name), asc(segments.id)),
    db
      .select({
        id: topics.id,
        name: topics.name,
        subscription: contactTopics.subscription,
      })
      .from(contactTopics)
      .innerJoin(topics, eq(topics.id, contactTopics.topicId))
      .where(and(eq(contactTopics.contactId, id), eq(topics.orgId, input.orgId)))
      .orderBy(byName(topics.name), asc(topics.id)),
  ];
  const results = await db.batch(
    writeBatch as [BatchStatement, ...BatchStatement[]],
  );
  const [writeMembership] = results[0] as Array<{ role: string }>;
  assertSegmentPermission(writeMembership, "audiences.manage");
  const [row] = results[results.length - 3] as Array<
    Omit<SegmentContactRecord, "segments" | "topics">
  >;
  const segmentRows = results[results.length - 2] as Array<{
    id: string;
    name: string;
  }>;
  const topicRows = results[results.length - 1] as Array<{
    id: string;
    name: string;
    subscription: string;
  }>;
  if (!row) {
    throw new SegmentError("CONTACT_NOT_FOUND");
  }

  return {
    ...row,
    segments: segmentRows.map((entry) => ({ id: entry.id, name: entry.name })),
    topics: topicRows.map((entry) => ({
      id: entry.id,
      name: entry.name,
      subscription: entry.subscription as "opt_in" | "opt_out",
    })),
  };
}

export async function removeContactFromSegment(input: {
  actorUserId: string;
  contactId: string;
  orgId: string;
  segmentId: string;
}): Promise<SegmentContactRecord> {
  await requireOrganizationPermission({
    ...input,
    permission: "audiences.manage",
  });
  const id = await resolveContactId(input.orgId, input.contactId);
  requireId(input.segmentId);

  const [[writeMembership], , [row], segmentRows, topicRows] = await db.batch([
    segmentMembershipQuery(input),
    db
      .delete(contactSegments)
      .where(
        and(
          eq(contactSegments.contactId, id),
          eq(contactSegments.segmentId, input.segmentId),
          actorHasSegmentPermission(input, "audiences.manage"),
        ),
      ),
    db
      .select(contactSelection)
      .from(contacts)
      .where(and(eq(contacts.id, id), eq(contacts.orgId, input.orgId)))
      .limit(1),
    db
      .select({ id: segments.id, name: segments.name })
      .from(contactSegments)
      .innerJoin(segments, eq(segments.id, contactSegments.segmentId))
      .where(
        and(eq(contactSegments.contactId, id), eq(segments.orgId, input.orgId)),
      )
      .orderBy(byName(segments.name), asc(segments.id)),
    db
      .select({
        id: topics.id,
        name: topics.name,
        subscription: contactTopics.subscription,
      })
      .from(contactTopics)
      .innerJoin(topics, eq(topics.id, contactTopics.topicId))
      .where(and(eq(contactTopics.contactId, id), eq(topics.orgId, input.orgId)))
      .orderBy(byName(topics.name), asc(topics.id)),
  ]);
  assertSegmentPermission(writeMembership, "audiences.manage");
  if (!row) {
    throw new SegmentError("CONTACT_NOT_FOUND");
  }

  return {
    ...row,
    segments: segmentRows.map((entry) => ({ id: entry.id, name: entry.name })),
    topics: topicRows.map((entry) => ({
      id: entry.id,
      name: entry.name,
      subscription: entry.subscription as "opt_in" | "opt_out",
    })),
  };
}

export async function setContactTopic(input: {
  actorUserId: string;
  contactId: string;
  orgId: string;
  payload: unknown;
  topicId: string;
}): Promise<SegmentContactRecord> {
  await requireOrganizationPermission({
    ...input,
    permission: "audiences.manage",
  });
  const id = await resolveContactId(input.orgId, input.contactId);

  if (
    !isRecordPayload(input.payload) ||
    Object.keys(input.payload).some((field) => field !== "subscription")
  ) {
    throw new SegmentError("VALIDATION_ERROR", [
      { field: "body", message: "Must be a JSON object with a subscription field." },
    ]);
  }

  const subscription =
    (input.payload as Record<string, unknown>)["subscription"] === "opt_out"
      ? "opt_out"
      : (input.payload as Record<string, unknown>)["subscription"] === "opt_in"
        ? "opt_in"
        : null;

  if (!subscription) {
    throw new SegmentError("VALIDATION_ERROR", [
      { field: "subscription", message: "Must be opt_in or opt_out." },
    ]);
  }

  await requireTopic(input.orgId, input.topicId);
  const actorCanManage = actorHasSegmentPermission(input, "audiences.manage");
  const writeBatch: BatchStatement[] = [
    segmentMembershipQuery(input),
    ...attachTopicStatements(
      input.orgId,
      [id],
      { id: input.topicId, subscription },
      new Date(),
      actorCanManage,
    ),
    db
      .select(contactSelection)
      .from(contacts)
      .where(and(eq(contacts.id, id), eq(contacts.orgId, input.orgId)))
      .limit(1),
    db
      .select({ id: segments.id, name: segments.name })
      .from(contactSegments)
      .innerJoin(segments, eq(segments.id, contactSegments.segmentId))
      .where(
        and(eq(contactSegments.contactId, id), eq(segments.orgId, input.orgId)),
      )
      .orderBy(byName(segments.name), asc(segments.id)),
    db
      .select({
        id: topics.id,
        name: topics.name,
        subscription: contactTopics.subscription,
      })
      .from(contactTopics)
      .innerJoin(topics, eq(topics.id, contactTopics.topicId))
      .where(and(eq(contactTopics.contactId, id), eq(topics.orgId, input.orgId)))
      .orderBy(byName(topics.name), asc(topics.id)),
  ];
  const results = await db.batch(
    writeBatch as [BatchStatement, ...BatchStatement[]],
  );
  const [writeMembership] = results[0] as Array<{ role: string }>;
  assertSegmentPermission(writeMembership, "audiences.manage");
  const [row] = results[results.length - 3] as Array<
    Omit<SegmentContactRecord, "segments" | "topics">
  >;
  const segmentRows = results[results.length - 2] as Array<{
    id: string;
    name: string;
  }>;
  const topicRows = results[results.length - 1] as Array<{
    id: string;
    name: string;
    subscription: string;
  }>;
  if (!row) {
    throw new SegmentError("CONTACT_NOT_FOUND");
  }

  return {
    ...row,
    segments: segmentRows.map((entry) => ({ id: entry.id, name: entry.name })),
    topics: topicRows.map((entry) => ({
      id: entry.id,
      name: entry.name,
      subscription: entry.subscription as "opt_in" | "opt_out",
    })),
  };
}

export async function updateContactTopics(input: {
  actorUserId: string;
  contactId: string;
  orgId: string;
  payload: unknown;
}): Promise<SegmentContactRecord> {
  await requireOrganizationPermission({
    ...input,
    permission: "audiences.manage",
  });
  const id = await resolveContactId(input.orgId, input.contactId);

  if (
    !isRecordPayload(input.payload) ||
    !Array.isArray(input.payload["topics"]) ||
    Object.keys(input.payload).some((field) => field !== "topics")
  ) {
    throw new SegmentError("VALIDATION_ERROR", [
      {
        field: "topics",
        message:
          "Provide an array of topic IDs with opt_in or opt_out subscriptions.",
      },
    ]);
  }

  const rawTopics = input.payload["topics"] as unknown[];
  if (rawTopics.length > MAX_CONTACT_TOPIC_REFS) {
    throw new SegmentError("VALIDATION_ERROR", [
      {
        field: "topics",
        message: `Provide at most ${MAX_CONTACT_TOPIC_REFS} topics.`,
      },
    ]);
  }

  const refs = rawTopics.map((entry) => {
    if (
      !isRecordPayload(entry) ||
      typeof entry["id"] !== "string" ||
      Object.keys(entry).some((field) => field !== "id" && field !== "subscription")
    ) {
      return null;
    }

    const subscription =
      entry["subscription"] === "opt_out"
        ? "opt_out"
        : entry["subscription"] === "opt_in"
          ? "opt_in"
          : null;

    if (!UUID_PATTERN.test(entry["id"]) || !subscription) {
      return null;
    }

    return { id: entry["id"].toLowerCase(), subscription };
  });

  if (refs.some((ref) => !ref)) {
    throw new SegmentError("VALIDATION_ERROR", [
      {
        field: "topics",
        message:
          "Each entry needs a valid topic ID and an opt_in or opt_out subscription.",
      },
    ]);
  }

  const validRefs = [
    ...new Map(
      (refs as { id: string; subscription: "opt_in" | "opt_out" }[]).map((ref) => [
        ref.id,
        ref,
      ]),
    ).values(),
  ];
  await requireTopics(
    input.orgId,
    validRefs.map((ref) => ref.id),
  );
  const actorCanManage = actorHasSegmentPermission(input, "audiences.manage");
  // Re-check actor permission and apply every topic change or none.
  const writeBatch: BatchStatement[] = [
    segmentMembershipQuery(input),
    ...attachStatements(
      input.orgId,
      [id],
      [],
      validRefs,
      new Date(),
      actorCanManage,
    ),
    db
      .select(contactSelection)
      .from(contacts)
      .where(and(eq(contacts.id, id), eq(contacts.orgId, input.orgId)))
      .limit(1),
    db
      .select({ id: segments.id, name: segments.name })
      .from(contactSegments)
      .innerJoin(segments, eq(segments.id, contactSegments.segmentId))
      .where(
        and(eq(contactSegments.contactId, id), eq(segments.orgId, input.orgId)),
      )
      .orderBy(byName(segments.name), asc(segments.id)),
    db
      .select({
        id: topics.id,
        name: topics.name,
        subscription: contactTopics.subscription,
      })
      .from(contactTopics)
      .innerJoin(topics, eq(topics.id, contactTopics.topicId))
      .where(and(eq(contactTopics.contactId, id), eq(topics.orgId, input.orgId)))
      .orderBy(byName(topics.name), asc(topics.id)),
  ];
  const results = await db.batch(
    writeBatch as [BatchStatement, ...BatchStatement[]],
  );
  const [writeMembership] = results[0] as Array<{ role: string }>;
  assertSegmentPermission(writeMembership, "audiences.manage");
  const [row] = results[results.length - 3] as Array<
    Omit<SegmentContactRecord, "segments" | "topics">
  >;
  const segmentRows = results[results.length - 2] as Array<{
    id: string;
    name: string;
  }>;
  const topicRows = results[results.length - 1] as Array<{
    id: string;
    name: string;
    subscription: string;
  }>;
  if (!row) {
    throw new SegmentError("CONTACT_NOT_FOUND");
  }

  return {
    ...row,
    segments: segmentRows.map((entry) => ({ id: entry.id, name: entry.name })),
    topics: topicRows.map((entry) => ({
      id: entry.id,
      name: entry.name,
      subscription: entry.subscription as "opt_in" | "opt_out",
    })),
  };
}

function isRecordPayload(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function truncateName(value: string): string | null {
  const cleaned = value
    .toWellFormed()
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .trim();
  if (!cleaned) return null;
  let bounded = cleaned.slice(0, 200);
  if (/[\ud800-\udbff]$/.test(bounded)) {
    bounded = bounded.slice(0, -1);
  }
  bounded = bounded.trimEnd();
  return bounded || null;
}

export async function removeContactTopic(input: {
  actorUserId: string;
  contactId: string;
  orgId: string;
  topicId: string;
}): Promise<SegmentContactRecord> {
  await requireOrganizationPermission({
    ...input,
    permission: "audiences.manage",
  });
  const id = await resolveContactId(input.orgId, input.contactId);

  if (!UUID_PATTERN.test(input.topicId)) {
    throw new SegmentError("TOPIC_NOT_FOUND");
  }

  const [[writeMembership], , [row], segmentRows, topicRows] = await db.batch([
    segmentMembershipQuery(input),
    db
      .delete(contactTopics)
      .where(
        and(
          eq(contactTopics.contactId, id),
          eq(contactTopics.topicId, input.topicId),
          actorHasSegmentPermission(input, "audiences.manage"),
        ),
      ),
    db
      .select(contactSelection)
      .from(contacts)
      .where(and(eq(contacts.id, id), eq(contacts.orgId, input.orgId)))
      .limit(1),
    db
      .select({ id: segments.id, name: segments.name })
      .from(contactSegments)
      .innerJoin(segments, eq(segments.id, contactSegments.segmentId))
      .where(
        and(eq(contactSegments.contactId, id), eq(segments.orgId, input.orgId)),
      )
      .orderBy(byName(segments.name), asc(segments.id)),
    db
      .select({
        id: topics.id,
        name: topics.name,
        subscription: contactTopics.subscription,
      })
      .from(contactTopics)
      .innerJoin(topics, eq(topics.id, contactTopics.topicId))
      .where(and(eq(contactTopics.contactId, id), eq(topics.orgId, input.orgId)))
      .orderBy(byName(topics.name), asc(topics.id)),
  ]);
  assertSegmentPermission(writeMembership, "audiences.manage");
  if (!row) {
    throw new SegmentError("CONTACT_NOT_FOUND");
  }

  return {
    ...row,
    segments: segmentRows.map((entry) => ({ id: entry.id, name: entry.name })),
    topics: topicRows.map((entry) => ({
      id: entry.id,
      name: entry.name,
      subscription: entry.subscription as "opt_in" | "opt_out",
    })),
  };
}

/** A name is null if its cell is blank, and undefined if there is no such cell. */
type ImportRow = {
  email: string;
  firstName: string | null | undefined;
  lastName: string | null | undefined;
  unsubscribed: boolean;
};

/** Anything else is refused: guessing "subscribed" would undo an opt-out. */
const IMPORT_FLAGS = new Map([
  ...["true", "t", "1", "yes", "y"].map((value) => [value, true] as const),
  ...["false", "f", "0", "no", "n", ""].map((value) => [value, false] as const),
]);

function parseImportRows(
  csv: string,
  columnMap: Record<string, string>,
): ImportRow[] {
  let table: string[][];
  try {
    table = parseCsvTable(csv);
  } catch (error) {
    if (error instanceof AudienceError) {
      if (error.code === "CSV_TOO_LARGE") {
        throw new SegmentError("CSV_TOO_LARGE");
      }
      throw new SegmentError("VALIDATION_ERROR", error.issues);
    }
    throw error;
  }
  const header = (table.shift() ?? []).map((cell) => cell.trim().toLowerCase());
  const columns = new Map<string, number>();

  const mappedColumns = Object.keys(columnMap).length === 0
    ? Object.fromEntries(
        ["email", "first_name", "last_name", "unsubscribed"]
          .filter((field) => header.includes(field))
          .map((field) => [field, field]),
      )
    : columnMap;
  for (const [field, label] of Object.entries(mappedColumns)) {
    const index = header.indexOf(label.trim().toLowerCase());

    if (index === -1) {
      throw new SegmentError("VALIDATION_ERROR", [
        {
          field: "column_map",
          message: `Column "${label}" was not found in the CSV header.`,
        },
      ]);
    }

    columns.set(field, index);
  }

  // A map can leave it out by mistake, and an opt-out in the file always counts.
  if (!columns.has("unsubscribed") && header.includes("unsubscribed")) {
    columns.set("unsubscribed", header.indexOf("unsubscribed"));
  }

  if (!columns.has("email")) {
    throw new SegmentError("VALIDATION_ERROR", [
      { field: "column_map", message: "Include an email column or map one explicitly." },
    ]);
  }

  const rows = csvDataRows(table);

  if (rows.length === 0) {
    throw new SegmentError("VALIDATION_ERROR", [
      { field: "csv", message: "Include at least one contact row." },
    ]);
  }

  const issues: { field: string; message: string }[] = [];
  const parsed: ImportRow[] = [];

  rows.forEach(({ cells, row }) => {
    const field = `csv.rows.${row}`;
    // A comma without quotes moves every cell after it, an opt-out among them.
    if (cells.slice(header.length).some((value) => value.trim())) {
      issues.push({
        field,
        message: `Has more columns than the first row (${header.length}). Put a value that contains a comma in quotes.`,
      });
      return;
    }
    const value = (column: string) => cells[columns.get(column) ?? -1]?.trim();
    const cell = (column: string) => value(column) ?? "";
    const name = (column: string) => {
      const given = value(column);
      return given === undefined ? undefined : truncateName(given);
    };
    const email = contactEmail(cell("email"));

    if (!email) {
      issues.push({ field: `${field}.email`, message: "Must be one plain email address." });
      return;
    }

    const unsubscribed = IMPORT_FLAGS.get(cell("unsubscribed").toLowerCase());
    if (unsubscribed === undefined) {
      issues.push({ field: `${field}.unsubscribed`, message: "Must be true, false, or blank." });
      return;
    }

    parsed.push({
      email,
      firstName: name("first_name"),
      lastName: name("last_name"),
      unsubscribed,
    });
  });

  if (issues.length > 0) {
    throw new SegmentError("VALIDATION_ERROR", issues.slice(0, 100));
  }

  const deduplicated = new Map<string, ImportRow>();
  for (const row of parsed) {
    const previous = deduplicated.get(row.email);
    deduplicated.set(row.email, {
      ...row,
      // A row that ends early says nothing about the name.
      firstName: row.firstName === undefined ? previous?.firstName : row.firstName,
      lastName: row.lastName === undefined ? previous?.lastName : row.lastName,
      // Never let a later duplicate row erase an explicit opt-out in the same file.
      unsubscribed: (previous?.unsubscribed ?? false) || row.unsubscribed,
    });
  }

  return [...deduplicated.values()];
}

export async function createContactImport(input: {
  actorUserId: string;
  now?: Date;
  orgId: string;
  payload: unknown;
}): Promise<ContactImportRecord> {
  let definition: ReturnType<typeof parseContactImportInput>;
  try {
    definition = parseContactImportInput(input.payload);
  } catch (error) {
    await requireOrganizationPermission({
      ...input,
      permission: "audiences.manage",
    });
    throw error;
  }
  const now = input.now ?? new Date();
  if (!Number.isFinite(now.getTime())) {
    throw new RangeError("Contact import timestamp must be a valid date.");
  }
  const importId = crypto.randomUUID();
  const actorCanManage = actorHasSegmentPermission(input, "audiences.manage");

  const [[initialMembership], , [record]] = await db.batch([
    segmentMembershipQuery(input),
    db.run(sql`
      insert into ${contactImports}
        (id, org_id, status, file_name, total_rows, created_rows, updated_rows, skipped_rows, created_at, updated_at)
      select ${importId}, ${input.orgId}, 'in_progress', ${definition.fileName},
             0, 0, 0, 0, ${now.getTime()}, ${now.getTime()}
      where ${actorCanManage}
    `),
    db
      .select(importSelection)
      .from(contactImports)
      .where(eq(contactImports.id, importId))
      .limit(1),
  ]);
  assertSegmentPermission(initialMembership, "audiences.manage");

  if (!record) {
    throw new SegmentError("CONTACT_IMPORT_NOT_FOUND");
  }

  try {
    const rows = parseImportRows(definition.csv, definition.columnMap);
    let created = 0;
    let updated = 0;
    let skipped = 0;

    const uniqueSegmentRefs = [
      ...new Map(definition.segments.map((segment) => [segment.id, segment])).values(),
    ];
    const uniqueTopicRefs = [
      ...new Map(definition.topics.map((topic) => [topic.id, topic])).values(),
    ];

    await requireSegmentsAndTopics(
      input.orgId,
      uniqueSegmentRefs.map((segment) => segment.id),
      uniqueTopicRefs.map((topic) => topic.id),
    );

    const existingByEmail = new Map<
      string,
      { id: string; unsubscribedAt: Date | null }
    >();
    const suppressedUnsubscribed = new Set<string>();
    const importEmails = rows.map((row) => row.email.toLowerCase());
    if (importEmails.length > 0) {
      const emailChunks = jsonChunks(importEmails);
      const readBatch: BatchStatement[] = [
        ...emailChunks.map((chunk) =>
          db
            .select({
              email: contacts.email,
              id: contacts.id,
              unsubscribedAt: contacts.unsubscribedAt,
            })
            .from(contacts)
            .where(
              and(
                eq(contacts.orgId, input.orgId),
                isNull(contacts.audienceId),
                inArray(
                  sql`lower(${contacts.email})`,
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
      const found = readResults
        .slice(0, emailChunks.length)
        .flatMap(
          (chunkRows) =>
            chunkRows as Array<{
              email: string;
              id: string;
              unsubscribedAt: Date | null;
            }>,
        );
      const suppressed = readResults
        .slice(emailChunks.length)
        .flatMap((chunkRows) => chunkRows as Array<{ email: string }>);
      for (const contact of found) {
        const key = contact.email.toLowerCase();
        if (!existingByEmail.has(key)) existingByEmail.set(key, contact);
      }
      for (const row of suppressed) {
        suppressedUnsubscribed.add(row.email.toLowerCase());
      }
    }

    const inserts: Array<{
      e: string;
      f: string | null;
      i: string;
      l: string | null;
      u: number | null;
    }> = [];
    // JSON leaves out what is undefined, and the update then keeps what is stored.
    const updates: Array<{
      f: string | null | undefined;
      i: string;
      l: string | null | undefined;
      u: number | null;
    }> = [];
    const touched: string[] = [];
    const optOuts: string[] = [];
    for (const row of rows) {
      const emailKey = row.email.toLowerCase();
      const existing = existingByEmail.get(emailKey);
      const isUnsubscribed =
        row.unsubscribed || suppressedUnsubscribed.has(emailKey);

      if (!existing) {
        const id = crypto.randomUUID();
        inserts.push({
          e: row.email,
          f: row.firstName ?? null,
          i: id,
          l: row.lastName ?? null,
          u: isUnsubscribed ? now.getTime() : null,
        });
        touched.push(id);
        created += 1;
      } else if (definition.onConflict === "skip") {
        // That leaves a contact as it is, but an opt-out counts whatever else is
        // asked: ignoring one would go on mailing somebody who said no.
        if (isUnsubscribed && !existing.unsubscribedAt) {
          optOuts.push(existing.id);
          updated += 1;
        } else {
          skipped += 1;
        }
      } else {
        updates.push({
          f: row.firstName,
          i: existing.id,
          l: row.lastName,
          u: isUnsubscribed && !existing.unsubscribedAt ? now.getTime() : null,
        });
        touched.push(existing.id);
        updated += 1;
      }
    }

    const updateStatements: BatchStatement[] = jsonChunks(updates).map((chunk) =>
      db.run(sql`
        update ${contacts}
        set first_name = case when json_type(src.value, '$.f') is null then ${contacts.firstName} else json_extract(src.value, '$.f') end,
            last_name = case when json_type(src.value, '$.l') is null then ${contacts.lastName} else json_extract(src.value, '$.l') end,
            unsubscribed_at = coalesce(${contacts.unsubscribedAt}, json_extract(src.value, '$.u')),
            updated_at = ${now.getTime()}
        from json_each(${chunk}) as src
        where ${contacts.id} = json_extract(src.value, '$.i')
          and ${contacts.orgId} = ${input.orgId}
          and ${actorCanManage}
      `),
    );

    const optOutStatements: BatchStatement[] = jsonChunks(optOuts).map((chunk) =>
      db
        .update(contacts)
        .set({
          unsubscribedAt: sql`coalesce(${contacts.unsubscribedAt}, ${now.getTime()})`,
          updatedAt: now,
        })
        .where(
          and(
            inArray(contacts.id, sql`(select value from json_each(${chunk}))`),
            eq(contacts.orgId, input.orgId),
            actorCanManage,
          ),
        ),
    );

    // Re-check actor permission atomically with contacts, links, and import counts.
    const writeBatch: BatchStatement[] = [
      segmentMembershipQuery(input),
      db
        .update(contactImports)
        .set({
          createdRows: created,
          skippedRows: skipped,
          status: "completed",
          totalRows: rows.length,
          updatedAt: now,
          updatedRows: updated,
        })
        .where(
          and(
            eq(contactImports.id, record.id),
            eq(contactImports.orgId, input.orgId),
            actorCanManage,
          ),
        )
        .returning(importSelection),
      ...jsonChunks(inserts).map((chunk) =>
        db.run(sql`
          insert into ${contacts}
            (id, org_id, audience_id, email, name, first_name, last_name, properties, unsubscribed_at, created_at, updated_at)
          select json_extract(value, '$.i'), ${input.orgId}, null,
                 json_extract(value, '$.e'), null,
                 json_extract(value, '$.f'), json_extract(value, '$.l'),
                 '{}', json_extract(value, '$.u'),
                 ${now.getTime()}, ${now.getTime()}
          from json_each(${chunk})
          where ${actorCanManage}
        `),
      ),
      ...updateStatements,
      ...optOutStatements,
      ...attachStatements(
        input.orgId,
        touched,
        uniqueSegmentRefs,
        uniqueTopicRefs,
        now,
        actorCanManage,
      ),
    ];
    const writeResults = await db.batch(
      writeBatch as [BatchStatement, ...BatchStatement[]],
    );
    const [writeMembership] = writeResults[0] as Array<{ role: string }>;
    assertSegmentPermission(writeMembership, "audiences.manage");
    const [completed] = writeResults[1] as Array<
      Parameters<typeof toImportRecord>[0]
    >;

    if (!completed) {
      throw new SegmentError("CONTACT_IMPORT_NOT_FOUND");
    }

    return toImportRecord(completed);
  } catch (error) {
    const message =
      error instanceof SegmentError && error.code === "VALIDATION_ERROR"
        ? "Correct the CSV rows and try again."
        : error instanceof SegmentError
          ? error.code
          : "The contact import failed.";

    await db
      .update(contactImports)
      .set({ error: message, status: "failed", updatedAt: new Date() })
      .where(
        and(
          eq(contactImports.id, record.id),
          eq(contactImports.orgId, input.orgId),
          // The contacts may be in even though the answer was lost.
          eq(contactImports.status, "in_progress"),
        ),
      );

    throw error;
  }
}

export async function listContactImports(input: {
  actorUserId: string;
  orgId: string;
}): Promise<ContactImportRecord[]> {
  const [[membership], rows] = await db.batch([
    segmentMembershipQuery(input),
    db
      .select(importSelection)
      .from(contactImports)
      .where(eq(contactImports.orgId, input.orgId))
      .orderBy(asc(contactImports.createdAt), asc(contactImports.id)),
  ]);
  assertSegmentPermission(membership, "audiences.read");

  return rows.map(toImportRecord);
}

export async function getContactImport(input: {
  actorUserId: string;
  importId: string;
  orgId: string;
}): Promise<ContactImportRecord> {
  if (!UUID_PATTERN.test(input.importId)) {
    await requireOrganizationPermission({
      ...input,
      permission: "audiences.read",
    });
    throw new SegmentError("CONTACT_IMPORT_NOT_FOUND");
  }

  const [[membership], [row]] = await db.batch([
    segmentMembershipQuery(input),
    db
      .select(importSelection)
      .from(contactImports)
      .where(
        and(
          eq(contactImports.id, input.importId),
          eq(contactImports.orgId, input.orgId),
        ),
      )
      .limit(1),
  ]);
  assertSegmentPermission(membership, "audiences.read");

  if (!row) {
    throw new SegmentError("CONTACT_IMPORT_NOT_FOUND");
  }

  return toImportRecord(row);
}

export type {
  ContactImportRecord,
  ContactPropertyRecord,
  SegmentContactRecord,
  SegmentRecord,
  TopicRecord,
};
