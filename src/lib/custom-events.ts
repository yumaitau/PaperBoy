import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import { db } from "@/db";
import {
  automationRuns,
  automations,
  contacts,
  customEventOccurrences,
  customEvents,
  orgMembers,
} from "@/db/schema";
import {
  isOrgRole,
  requirePermission,
  rolesWithPermission,
  type OrgPermission,
} from "@/lib/authorization";
import {
  CustomEventError,
  parseCreateEventInput,
  parseSendEventInput,
  parseUpdateEventInput,
  validateEventPayload,
  type EventDefinitionRecord,
  type EventOccurrenceRecord,
} from "@/lib/custom-event-core";

export type { EventDefinitionRecord, EventOccurrenceRecord };
import { isPostgresErrorCode } from "@/lib/postgres-errors";

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const definitionSelection = {
  createdAt: customEvents.createdAt,
  id: customEvents.id,
  name: customEvents.name,
  schema: customEvents.schema,
  updatedAt: customEvents.updatedAt,
};

function isUniqueViolation(error: unknown): boolean {
  return isPostgresErrorCode(error, "23505");
}

function eventMembershipQuery(input: { actorUserId: string; orgId: string }) {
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

function assertEventPermission(
  membership: { role: string } | undefined,
  permission: OrgPermission,
): void {
  if (!membership || !isOrgRole(membership.role)) {
    throw new CustomEventError("MEMBERSHIP_REQUIRED");
  }
  requirePermission(membership.role, permission);
}

function actorHasEventPermission(
  input: { actorUserId: string; orgId: string },
  permission: OrgPermission,
) {
  return sql`exists (select 1 from ${orgMembers}
    where ${orgMembers.orgId} = ${input.orgId}
      and ${orgMembers.userId} = ${input.actorUserId}
      and ${inArray(orgMembers.role, rolesWithPermission(permission))})`;
}

async function requireEventsPermission(input: {
  actorUserId: string | null;
  orgId: string;
  permission: OrgPermission;
}): Promise<string> {
  if (!input.actorUserId) {
    throw new CustomEventError("MEMBERSHIP_REQUIRED");
  }

  const [membership] = await eventMembershipQuery({
    actorUserId: input.actorUserId,
    orgId: input.orgId,
  });

  assertEventPermission(membership, input.permission);
  return input.actorUserId;
}

function toDefinition(row: {
  createdAt: Date;
  id: string;
  name: string;
  schema: Record<string, "string" | "number" | "boolean" | "date"> | null;
  updatedAt: Date;
}): EventDefinitionRecord {
  return row;
}

function boundedLimit(limit?: number): number {
  return typeof limit === "number" && Number.isFinite(limit)
    ? Math.max(1, Math.min(Math.trunc(limit), 100))
    : 100;
}

function parseEventIdentifier(identifier: string): {
  isUuid: boolean;
  name: string;
} | null {
  if (UUID_PATTERN.test(identifier)) {
    return { isUuid: true, name: identifier };
  }
  if (/[\u0000-\u001f\u007f]/.test(identifier)) {
    return null;
  }
  const name = identifier.trim();
  if (!name || name.length > 120) {
    return null;
  }
  return { isUuid: false, name };
}

function definitionLookupQuery(orgId: string, identifier: string) {
  const parsed = parseEventIdentifier(identifier);
  if (!parsed) {
    return null;
  }
  return db
    .select(definitionSelection)
    .from(customEvents)
    .where(
      parsed.isUuid
        ? and(
            eq(customEvents.id, identifier),
            eq(customEvents.orgId, orgId),
          )
        : and(
            eq(customEvents.orgId, orgId),
            sql`lower(${customEvents.name}) = lower(${parsed.name})`,
          ),
    )
    .limit(1);
}

export async function createEvent(input: {
  actorUserId: string | null;
  orgId: string;
  payload: unknown;
}): Promise<EventDefinitionRecord> {
  if (!input.actorUserId) {
    throw new CustomEventError("MEMBERSHIP_REQUIRED");
  }
  let definition: ReturnType<typeof parseCreateEventInput>;
  try {
    definition = parseCreateEventInput(input.payload);
  } catch (error) {
    await requireEventsPermission({ ...input, permission: "events.manage" });
    throw error;
  }

  try {
    const nowMs = Date.now();
    const [[membership], [created]] = await db.batch([
      eventMembershipQuery({ actorUserId: input.actorUserId, orgId: input.orgId }),
      db
        .insert(customEvents)
        .select(
          db
            .select({
              id: sql`${crypto.randomUUID()}`.as("id"),
              orgId: sql`${input.orgId}`.as("org_id"),
              name: sql`${definition.name}`.as("name"),
              schema: sql`${definition.schema === null ? null : JSON.stringify(definition.schema)}`.as("schema"),
              createdAt: sql`${nowMs}`.as("created_at"),
              updatedAt: sql`${nowMs}`.as("updated_at"),
            })
            .from(sql`(select 1)`)
            .where(
              actorHasEventPermission(
                { actorUserId: input.actorUserId, orgId: input.orgId },
                "events.manage",
              ),
            ),
        )
        .returning(definitionSelection),
    ]);
    assertEventPermission(membership, "events.manage");

    if (!created) {
      throw new CustomEventError("EVENT_NOT_FOUND");
    }

    return toDefinition(created);
  } catch (error) {
    if (isUniqueViolation(error)) {
      throw new CustomEventError("EVENT_EXISTS");
    }

    throw error;
  }
}

export async function listEvents(input: {
  actorUserId: string | null;
  limit?: number;
  orgId: string;
}): Promise<EventDefinitionRecord[]> {
  if (!input.actorUserId) {
    throw new CustomEventError("MEMBERSHIP_REQUIRED");
  }
  const limit = boundedLimit(input.limit);
  const [[membership], rows] = await db.batch([
    eventMembershipQuery({ actorUserId: input.actorUserId, orgId: input.orgId }),
    db
      .select(definitionSelection)
      .from(customEvents)
      .where(eq(customEvents.orgId, input.orgId))
      .orderBy(asc(customEvents.name), asc(customEvents.id))
      .limit(limit),
  ]);
  assertEventPermission(membership, "events.read");

  return rows.map(toDefinition);
}

export async function getEvent(input: {
  actorUserId: string | null;
  identifier: string;
  orgId: string;
}): Promise<EventDefinitionRecord> {
  if (!input.actorUserId) {
    throw new CustomEventError("MEMBERSHIP_REQUIRED");
  }
  const lookup = definitionLookupQuery(input.orgId, input.identifier);
  if (!lookup) {
    await requireEventsPermission({ ...input, permission: "events.read" });
    throw new CustomEventError("EVENT_NOT_FOUND");
  }
  const [[membership], [row]] = await db.batch([
    eventMembershipQuery({ actorUserId: input.actorUserId, orgId: input.orgId }),
    lookup,
  ]);
  assertEventPermission(membership, "events.read");
  if (!row) {
    throw new CustomEventError("EVENT_NOT_FOUND");
  }
  return toDefinition(row);
}

export async function updateEvent(input: {
  actorUserId: string | null;
  identifier: string;
  orgId: string;
  payload: unknown;
}): Promise<EventDefinitionRecord> {
  if (!input.actorUserId) {
    throw new CustomEventError("MEMBERSHIP_REQUIRED");
  }
  const parsedIdentifier = parseEventIdentifier(input.identifier);
  if (!parsedIdentifier) {
    await requireEventsPermission({ ...input, permission: "events.manage" });
    throw new CustomEventError("EVENT_NOT_FOUND");
  }
  const { isUuid, name } = parsedIdentifier;

  let definition: ReturnType<typeof parseUpdateEventInput>;
  try {
    definition = parseUpdateEventInput(input.payload);
  } catch (error) {
    const lookup = definitionLookupQuery(input.orgId, input.identifier);
    const [[membership], [resolved]] = lookup
      ? await db.batch([
          eventMembershipQuery({ actorUserId: input.actorUserId, orgId: input.orgId }),
          lookup,
        ])
      : [await eventMembershipQuery({ actorUserId: input.actorUserId, orgId: input.orgId }), []];
    assertEventPermission(membership, "events.manage");
    if (!resolved) {
      throw new CustomEventError("EVENT_NOT_FOUND");
    }
    throw error;
  }

  try {
    const [[membership], [updated]] = await db.batch([
      eventMembershipQuery({ actorUserId: input.actorUserId, orgId: input.orgId }),
      db
        .update(customEvents)
        .set({ ...definition, updatedAt: new Date() })
        .where(
          and(
            eq(customEvents.orgId, input.orgId),
            isUuid
              ? eq(customEvents.id, input.identifier)
              : sql`lower(${customEvents.name}) = lower(${name})`,
            actorHasEventPermission(
              { actorUserId: input.actorUserId, orgId: input.orgId },
              "events.manage",
            ),
          ),
        )
        .returning(definitionSelection),
    ]);
    assertEventPermission(membership, "events.manage");

    if (!updated) {
      throw new CustomEventError("EVENT_NOT_FOUND");
    }

    return toDefinition(updated);
  } catch (error) {
    if (isUniqueViolation(error)) {
      throw new CustomEventError("EVENT_EXISTS");
    }

    throw error;
  }
}

export async function deleteEvent(input: {
  actorUserId: string | null;
  identifier: string;
  orgId: string;
}): Promise<void> {
  if (!input.actorUserId) {
    throw new CustomEventError("MEMBERSHIP_REQUIRED");
  }
  const parsedIdentifier = parseEventIdentifier(input.identifier);
  if (!parsedIdentifier) {
    await requireEventsPermission({ ...input, permission: "events.delete" });
    throw new CustomEventError("EVENT_NOT_FOUND");
  }
  const { isUuid, name } = parsedIdentifier;

  const [[membership], deleted] = await db.batch([
    eventMembershipQuery({ actorUserId: input.actorUserId, orgId: input.orgId }),
    db
      .delete(customEvents)
      .where(
        and(
          eq(customEvents.orgId, input.orgId),
          isUuid
            ? eq(customEvents.id, input.identifier)
            : sql`lower(${customEvents.name}) = lower(${name})`,
          actorHasEventPermission(
            { actorUserId: input.actorUserId, orgId: input.orgId },
            "events.delete",
          ),
        ),
      )
      .returning({ id: customEvents.id }),
  ]);
  assertEventPermission(membership, "events.delete");

  if (deleted.length === 0) {
    throw new CustomEventError("EVENT_NOT_FOUND");
  }
}

export async function sendCustomEvent(input: {
  actorUserId: string | null;
  now?: Date;
  orgId: string;
  payload: unknown;
}): Promise<EventOccurrenceRecord> {
  if (!input.actorUserId) {
    throw new CustomEventError("MEMBERSHIP_REQUIRED");
  }

  let definition: ReturnType<typeof parseSendEventInput>;
  try {
    definition = parseSendEventInput(input.payload);
  } catch (error) {
    await requireEventsPermission({ ...input, permission: "events.manage" });
    throw error;
  }
  const now = input.now ?? new Date();

  let contactEmail: string | null = null;

  const membershipLookup = eventMembershipQuery({
    actorUserId: input.actorUserId,
    orgId: input.orgId,
  });
  const existingQuery = db
    .select({ id: customEvents.id, name: customEvents.name, schema: customEvents.schema })
    .from(customEvents)
    .where(
      and(
        eq(customEvents.orgId, input.orgId),
        sql`lower(${customEvents.name}) = lower(${definition.event})`,
      ),
    )
    .limit(1);

  let existing:
    | {
        id: string;
        name: string;
        schema: Record<string, "string" | "number" | "boolean" | "date"> | null;
      }
    | undefined;

  if (definition.contactId) {
    const [[membership], [contact], [foundEvent]] = await db.batch([
      membershipLookup,
      db
        .select({ email: contacts.email })
        .from(contacts)
        .where(
          and(eq(contacts.id, definition.contactId), eq(contacts.orgId, input.orgId)),
        )
        .limit(1),
      existingQuery,
    ]);

    assertEventPermission(membership, "events.manage");

    if (!contact) {
      throw new CustomEventError("VALIDATION_ERROR", [
        { field: "contact_id", message: "No contact with that ID exists in this organization." },
      ]);
    }

    contactEmail = contact.email;
    existing = foundEvent;
  } else {
    const [[membership], [foundEvent]] = await db.batch([
      membershipLookup,
      existingQuery,
    ]);
    assertEventPermission(membership, "events.manage");
    if (definition.email) {
      contactEmail = definition.email;
    }
    existing = foundEvent;
  }

  if (existing) {
    const issues = validateEventPayload(existing.schema, definition.payload);
    if (issues.length > 0) {
      throw new CustomEventError("VALIDATION_ERROR", issues.slice(0, 100));
    }
  }

  const occurrenceId = crypto.randomUUID();
  const name = existing?.name ?? definition.event;
  const actorCanManage = actorHasEventPermission(
    { actorUserId: input.actorUserId, orgId: input.orgId },
    "events.manage",
  );
  // The occurrence and the runs of every enabled automation it triggers commit
  // together; actor permission and the trigger set are evaluated inside the
  // same atomic batch. If the event definition was concurrently deleted,
  // event_id resolves cleanly to NULL instead of tripping a FK failure.
  const [[writeMembership], inserted] = await db.batch([
    eventMembershipQuery({ actorUserId: input.actorUserId, orgId: input.orgId }),
    db
      .insert(customEventOccurrences)
      .select(
        db
          .select({
            id: sql`${occurrenceId}`.as("id"),
            orgId: sql`${input.orgId}`.as("org_id"),
            eventId: (existing
              ? sql`(select ${customEvents.id} from ${customEvents} where ${customEvents.id} = ${existing.id} and ${customEvents.orgId} = ${input.orgId} limit 1)`
              : sql`null`
            ).as("event_id"),
            name: sql`${name}`.as("name"),
            contactEmail: sql`${contactEmail}`.as("contact_email"),
            payload: sql`${JSON.stringify(definition.payload)}`.as("payload"),
            createdAt: sql`${now.getTime()}`.as("created_at"),
          })
          .from(sql`(select 1)`)
          .where(actorCanManage),
      )
      .returning({
        contactEmail: customEventOccurrences.contactEmail,
        createdAt: customEventOccurrences.createdAt,
        eventId: customEventOccurrences.eventId,
        id: customEventOccurrences.id,
        name: customEventOccurrences.name,
        payload: customEventOccurrences.payload,
      }),
    db.run(sql`
      insert into ${automationRuns}
        (id, org_id, automation_id, occurrence_id, status, created_at, updated_at)
      select lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' ||
               substr(hex(randomblob(2)), 2) || '-' ||
               substr('89ab', 1 + (random() & 3), 1) ||
               substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6))),
             ${input.orgId}, ${automations.id}, ${occurrenceId}, 'completed',
             ${now.getTime()}, ${now.getTime()}
      from ${automations}
      where ${automations.orgId} = ${input.orgId}
        and ${automations.status} = 'enabled'
        and lower(${automations.triggerEvent}) = lower(${name})
        and ${actorCanManage}
        and exists (select 1 from ${customEventOccurrences} where ${customEventOccurrences.id} = ${occurrenceId})
    `),
  ]);
  assertEventPermission(writeMembership, "events.manage");
  const [occurrence] = inserted;

  if (!occurrence) {
    throw new CustomEventError("EVENT_NOT_FOUND");
  }

  return occurrence;
}

export async function listEventOccurrences(input: {
  actorUserId: string | null;
  limit?: number;
  orgId: string;
}): Promise<EventOccurrenceRecord[]> {
  if (!input.actorUserId) {
    throw new CustomEventError("MEMBERSHIP_REQUIRED");
  }
  const limit = boundedLimit(input.limit);
  const [[membership], rows] = await db.batch([
    eventMembershipQuery({ actorUserId: input.actorUserId, orgId: input.orgId }),
    db
      .select({
        contactEmail: customEventOccurrences.contactEmail,
        createdAt: customEventOccurrences.createdAt,
        eventId: customEventOccurrences.eventId,
        id: customEventOccurrences.id,
        name: customEventOccurrences.name,
        payload: customEventOccurrences.payload,
      })
      .from(customEventOccurrences)
      .where(eq(customEventOccurrences.orgId, input.orgId))
      .orderBy(desc(customEventOccurrences.createdAt), desc(customEventOccurrences.id))
      .limit(limit),
  ]);
  assertEventPermission(membership, "events.read");
  return rows;
}
