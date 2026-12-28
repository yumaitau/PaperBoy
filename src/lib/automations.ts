import { and, asc, desc, eq, inArray, sql, type SQL } from "drizzle-orm";
import { db } from "@/db";
import {
  automationRuns,
  automations,
  orgMembers,
} from "@/db/schema";
import {
  isOrgRole,
  requirePermission,
  rolesWithPermission,
  type OrgPermission,
} from "@/lib/authorization";
import {
  AutomationError,
  parseCreateAutomationInput,
  parseUpdateAutomationInput,
  type AutomationRecord,
  type AutomationRunRecord,
} from "@/lib/automation-core";

export type { AutomationRecord, AutomationRunRecord };

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const automationSelection = {
  connections: automations.connections,
  createdAt: automations.createdAt,
  id: automations.id,
  name: automations.name,
  status: automations.status,
  steps: automations.steps,
  triggerEvent: automations.triggerEvent,
  updatedAt: automations.updatedAt,
};

const runSelection = {
  automationId: automationRuns.automationId,
  createdAt: automationRuns.createdAt,
  id: automationRuns.id,
  occurrenceId: automationRuns.occurrenceId,
  status: automationRuns.status,
  updatedAt: automationRuns.updatedAt,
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

function assertAutomationsPermission(
  membership: { role: string } | undefined,
  permission: OrgPermission,
): void {
  if (!membership || !isOrgRole(membership.role)) {
    throw new AutomationError("MEMBERSHIP_REQUIRED");
  }

  requirePermission(membership.role, permission);
}

async function requireAutomationsPermission(input: {
  actorUserId: string | null;
  orgId: string;
  permission: OrgPermission;
}): Promise<void> {
  if (!input.actorUserId) {
    throw new AutomationError("MEMBERSHIP_REQUIRED");
  }

  const [membership] = await membershipQuery({
    actorUserId: input.actorUserId,
    orgId: input.orgId,
  });
  assertAutomationsPermission(membership, input.permission);
}

function toAutomation(row: {
  connections: unknown[];
  createdAt: Date;
  id: string;
  name: string;
  status: string;
  steps: unknown[];
  triggerEvent: string;
  updatedAt: Date;
}): AutomationRecord {
  return {
    ...row,
    status: row.status as "enabled" | "disabled",
  };
}

function automationIdQuery(orgId: string, automationId: string) {
  return db
    .select({ id: automations.id })
    .from(automations)
    .where(and(eq(automations.id, automationId), eq(automations.orgId, orgId)))
    .limit(1);
}

export async function createAutomation(input: {
  actorUserId: string | null;
  orgId: string;
  payload: unknown;
}): Promise<AutomationRecord> {
  if (!input.actorUserId) {
    throw new AutomationError("MEMBERSHIP_REQUIRED");
  }
  let definition: ReturnType<typeof parseCreateAutomationInput>;
  try {
    definition = parseCreateAutomationInput(input.payload);
  } catch (error) {
    await requireAutomationsPermission({ ...input, permission: "automations.manage" });
    throw error;
  }

  const nowMs = Date.now();
  const [[membership], [created]] = await db.batch([
    membershipQuery({ actorUserId: input.actorUserId, orgId: input.orgId }),
    db
      .insert(automations)
      .select(
        db
          .select({
            id: sql`${crypto.randomUUID()}`.as("id"),
            orgId: sql`${input.orgId}`.as("org_id"),
            name: sql`${definition.name}`.as("name"),
            status: sql`${definition.status}`.as("status"),
            triggerEvent: sql`${definition.triggerEvent}`.as("trigger_event"),
            steps: sql`${JSON.stringify(definition.steps)}`.as("steps"),
            connections: sql`${JSON.stringify(definition.connections)}`.as("connections"),
            createdAt: sql`${nowMs}`.as("created_at"),
            updatedAt: sql`${nowMs}`.as("updated_at"),
          })
          .from(sql`(select 1)`)
          .where(
            actorHasAutomationPermission(
              { actorUserId: input.actorUserId, orgId: input.orgId },
              "automations.manage",
            ),
          ),
      )
      .returning(automationSelection),
  ]);
  assertAutomationsPermission(membership, "automations.manage");

  if (!created) {
    throw new AutomationError("AUTOMATION_NOT_FOUND");
  }

  return toAutomation(created);
}

export async function listAutomations(input: {
  actorUserId: string | null;
  orgId: string;
  status?: string | null;
}): Promise<AutomationRecord[]> {
  if (!input.actorUserId) {
    throw new AutomationError("MEMBERSHIP_REQUIRED");
  }
  if (input.status && input.status !== "enabled" && input.status !== "disabled") {
    await requireAutomationsPermission({ ...input, permission: "automations.read" });
    throw new AutomationError("VALIDATION_ERROR", [
      { field: "status", message: "Must be enabled or disabled." },
    ]);
  }

  const [[membership], rows] = await db.batch([
    membershipQuery({ actorUserId: input.actorUserId, orgId: input.orgId }),
    db
      .select(automationSelection)
      .from(automations)
      .where(
        and(
          eq(automations.orgId, input.orgId),
          ...(input.status ? [eq(automations.status, input.status)] : []),
        ),
      )
      .orderBy(asc(automations.createdAt), asc(automations.id)),
  ]);
  assertAutomationsPermission(membership, "automations.read");

  return rows.map(toAutomation);
}

export async function getAutomation(input: {
  actorUserId: string | null;
  automationId: string;
  orgId: string;
}): Promise<AutomationRecord> {
  if (!input.actorUserId) {
    throw new AutomationError("MEMBERSHIP_REQUIRED");
  }
  if (!UUID_PATTERN.test(input.automationId)) {
    await requireAutomationsPermission({ ...input, permission: "automations.read" });
    throw new AutomationError("AUTOMATION_NOT_FOUND");
  }

  const [[membership], [row]] = await db.batch([
    membershipQuery({ actorUserId: input.actorUserId, orgId: input.orgId }),
    db
      .select(automationSelection)
      .from(automations)
      .where(
        and(
          eq(automations.id, input.automationId),
          eq(automations.orgId, input.orgId),
        ),
      )
      .limit(1),
  ]);
  assertAutomationsPermission(membership, "automations.read");

  if (!row) {
    throw new AutomationError("AUTOMATION_NOT_FOUND");
  }

  return toAutomation(row);
}

function actorHasAutomationPermission(
  input: { actorUserId: string; orgId: string },
  permission: OrgPermission,
) {
  return sql`exists (select 1 from ${orgMembers}
    where ${orgMembers.orgId} = ${input.orgId}
      and ${orgMembers.userId} = ${input.actorUserId}
      and ${inArray(orgMembers.role, rolesWithPermission(permission))})`;
}

export async function updateAutomation(input: {
  actorUserId: string | null;
  automationId: string;
  orgId: string;
  payload: unknown;
}): Promise<AutomationRecord> {
  if (!input.actorUserId) {
    throw new AutomationError("MEMBERSHIP_REQUIRED");
  }
  if (!UUID_PATTERN.test(input.automationId)) {
    await requireAutomationsPermission({ ...input, permission: "automations.manage" });
    throw new AutomationError("AUTOMATION_NOT_FOUND");
  }

  let definition: ReturnType<typeof parseUpdateAutomationInput>;
  try {
    definition = parseUpdateAutomationInput(input.payload);
  } catch (error) {
    await requireAutomationsPermission({ ...input, permission: "automations.manage" });
    throw error;
  }

  const [[membership], [updated]] = await db.batch([
    membershipQuery({ actorUserId: input.actorUserId, orgId: input.orgId }),
    db
      .update(automations)
      .set({
        ...(definition.name !== undefined ? { name: definition.name } : {}),
        ...(definition.status !== undefined ? { status: definition.status } : {}),
        ...(definition.steps !== undefined ? { steps: definition.steps } : {}),
        ...(definition.connections !== undefined
          ? { connections: definition.connections }
          : {}),
        ...(definition.triggerEvent !== undefined
          ? { triggerEvent: definition.triggerEvent }
          : {}),
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(automations.id, input.automationId),
          eq(automations.orgId, input.orgId),
          actorHasAutomationPermission(
            { actorUserId: input.actorUserId, orgId: input.orgId },
            "automations.manage",
          ),
        ),
      )
      .returning(automationSelection),
  ]);
  assertAutomationsPermission(membership, "automations.manage");

  if (!updated) {
    throw new AutomationError("AUTOMATION_NOT_FOUND");
  }

  return toAutomation(updated);
}

export async function deleteAutomation(input: {
  actorUserId: string | null;
  automationId: string;
  orgId: string;
}): Promise<void> {
  if (!input.actorUserId) {
    throw new AutomationError("MEMBERSHIP_REQUIRED");
  }
  if (!UUID_PATTERN.test(input.automationId)) {
    await requireAutomationsPermission({ ...input, permission: "automations.delete" });
    throw new AutomationError("AUTOMATION_NOT_FOUND");
  }

  const [[membership], deleted] = await db.batch([
    membershipQuery({ actorUserId: input.actorUserId, orgId: input.orgId }),
    db
      .delete(automations)
      .where(
        and(
          eq(automations.id, input.automationId),
          eq(automations.orgId, input.orgId),
          actorHasAutomationPermission(
            { actorUserId: input.actorUserId, orgId: input.orgId },
            "automations.delete",
          ),
        ),
      )
      .returning({ id: automations.id }),
  ]);
  assertAutomationsPermission(membership, "automations.delete");

  if (deleted.length !== 1) {
    throw new AutomationError("AUTOMATION_NOT_FOUND");
  }
}

export async function duplicateAutomation(input: {
  actorUserId: string | null;
  automationId: string;
  orgId: string;
}): Promise<AutomationRecord> {
  if (!input.actorUserId) {
    throw new AutomationError("MEMBERSHIP_REQUIRED");
  }
  if (!UUID_PATTERN.test(input.automationId)) {
    await requireAutomationsPermission({ ...input, permission: "automations.manage" });
    throw new AutomationError("AUTOMATION_NOT_FOUND");
  }

  const [[membership], [source]] = await db.batch([
    membershipQuery({ actorUserId: input.actorUserId, orgId: input.orgId }),
    db
      .select(automationSelection)
      .from(automations)
      .where(
        and(
          eq(automations.id, input.automationId),
          eq(automations.orgId, input.orgId),
        ),
      )
      .limit(1),
  ]);
  assertAutomationsPermission(membership, "automations.manage");

  if (!source) {
    throw new AutomationError("AUTOMATION_NOT_FOUND");
  }

  let copyName = `Copy of ${source.name.toWellFormed()}`.slice(0, 120);
  if (/[\ud800-\udbff]$/.test(copyName)) {
    copyName = copyName.slice(0, -1);
  }
  copyName = copyName.trimEnd();
  const nowMs = Date.now();
  const [[writeMembership], [created]] = await db.batch([
    membershipQuery({ actorUserId: input.actorUserId, orgId: input.orgId }),
    db
      .insert(automations)
      .select(
        db
          .select({
            id: sql`${crypto.randomUUID()}`.as("id"),
            orgId: sql`${input.orgId}`.as("org_id"),
            name: sql`${copyName}`.as("name"),
            status: sql`'disabled'`.as("status"),
            triggerEvent: sql`${source.triggerEvent}`.as("trigger_event"),
            steps: sql`${JSON.stringify(source.steps)}`.as("steps"),
            connections: sql`${JSON.stringify(source.connections)}`.as("connections"),
            createdAt: sql`${nowMs}`.as("created_at"),
            updatedAt: sql`${nowMs}`.as("updated_at"),
          })
          .from(sql`(select 1)`)
          .where(
            actorHasAutomationPermission(
              { actorUserId: input.actorUserId, orgId: input.orgId },
              "automations.manage",
            ),
          ),
      )
      .returning(automationSelection),
  ]);
  assertAutomationsPermission(writeMembership, "automations.manage");

  if (!created) {
    throw new AutomationError("AUTOMATION_NOT_FOUND");
  }

  return toAutomation(created);
}

export async function stopAutomation(input: {
  actorUserId: string | null;
  automationId: string;
  orgId: string;
}): Promise<AutomationRecord> {
  if (!input.actorUserId) {
    throw new AutomationError("MEMBERSHIP_REQUIRED");
  }
  if (!UUID_PATTERN.test(input.automationId)) {
    await requireAutomationsPermission({ ...input, permission: "automations.manage" });
    throw new AutomationError("AUTOMATION_NOT_FOUND");
  }

  const [[membership], [updated]] = await db.batch([
    membershipQuery({ actorUserId: input.actorUserId, orgId: input.orgId }),
    db
      .update(automations)
      .set({ status: "disabled", updatedAt: new Date() })
      .where(
        and(
          eq(automations.id, input.automationId),
          eq(automations.orgId, input.orgId),
          actorHasAutomationPermission(
            { actorUserId: input.actorUserId, orgId: input.orgId },
            "automations.manage",
          ),
        ),
      )
      .returning(automationSelection),
  ]);
  assertAutomationsPermission(membership, "automations.manage");

  if (!updated) {
    throw new AutomationError("AUTOMATION_NOT_FOUND");
  }

  return toAutomation(updated);
}

function toRun(row: {
  automationId: string;
  createdAt: Date;
  id: string;
  occurrenceId: string | null;
  status: string;
  updatedAt: Date;
}): AutomationRunRecord {
  return { ...row, status: row.status as "completed" | "failed" };
}

/** Newest first. `after` is the ID of the last run received; unknown IDs throw. */
export async function listAutomationRuns(input: {
  actorUserId: string | null;
  after?: string;
  automationId: string;
  limit?: number;
  orgId: string;
}): Promise<AutomationRunRecord[]> {
  if (!input.actorUserId) {
    throw new AutomationError("MEMBERSHIP_REQUIRED");
  }
  if (!UUID_PATTERN.test(input.automationId)) {
    await requireAutomationsPermission({ ...input, permission: "automations.read" });
    throw new AutomationError("AUTOMATION_NOT_FOUND");
  }
  const limit = input.limit ?? 100;
  const limitIsValid = Number.isInteger(limit) && limit >= 1 && limit <= 100;
  const inScope = and(
    eq(automationRuns.automationId, input.automationId),
    eq(automationRuns.orgId, input.orgId),
  );
  let start: SQL | undefined;
  if (input.after || !limitIsValid) {
    const [[membership], [automation], [last]] = await db.batch([
      membershipQuery({ actorUserId: input.actorUserId, orgId: input.orgId }),
      automationIdQuery(input.orgId, input.automationId),
      db
        .select({ createdAt: automationRuns.createdAt, id: automationRuns.id })
        .from(automationRuns)
        .where(and(eq(automationRuns.id, input.after ?? ""), inScope))
        .limit(1),
    ]);
    assertAutomationsPermission(membership, "automations.read");
    if (!automation) throw new AutomationError("AUTOMATION_NOT_FOUND");
    if (!limitIsValid) {
      throw new AutomationError("VALIDATION_ERROR", [
        { field: "limit", message: "Must be a whole number from 1 to 100." },
      ]);
    }
    if (!last) {
      throw new AutomationError("VALIDATION_ERROR", [
        { field: "after", message: "Must be the ID of the last run you received." },
      ]);
    }
    start = sql`(${automationRuns.createdAt}, ${automationRuns.id}) < (${last.createdAt.getTime()}, ${last.id})`;
  }

  const [[membership], [automation], rows] = await db.batch([
    membershipQuery({ actorUserId: input.actorUserId, orgId: input.orgId }),
    automationIdQuery(input.orgId, input.automationId),
    db
      .select(runSelection)
      .from(automationRuns)
      .where(and(inScope, start))
      .orderBy(desc(automationRuns.createdAt), desc(automationRuns.id))
      .limit(limit),
  ]);
  assertAutomationsPermission(membership, "automations.read");
  if (!automation) {
    throw new AutomationError("AUTOMATION_NOT_FOUND");
  }

  return rows.map(toRun);
}

export async function getAutomationRun(input: {
  actorUserId: string | null;
  automationId: string;
  orgId: string;
  runId: string;
}): Promise<AutomationRunRecord> {
  if (!input.actorUserId) {
    throw new AutomationError("MEMBERSHIP_REQUIRED");
  }
  if (!UUID_PATTERN.test(input.automationId)) {
    await requireAutomationsPermission({ ...input, permission: "automations.read" });
    throw new AutomationError("AUTOMATION_NOT_FOUND");
  }
  if (!UUID_PATTERN.test(input.runId)) {
    const [[membership], [automation]] = await db.batch([
      membershipQuery({ actorUserId: input.actorUserId, orgId: input.orgId }),
      automationIdQuery(input.orgId, input.automationId),
    ]);
    assertAutomationsPermission(membership, "automations.read");
    if (!automation) {
      throw new AutomationError("AUTOMATION_NOT_FOUND");
    }
    throw new AutomationError("RUN_NOT_FOUND");
  }

  const [[membership], [automation], [row]] = await db.batch([
    membershipQuery({ actorUserId: input.actorUserId, orgId: input.orgId }),
    automationIdQuery(input.orgId, input.automationId),
    db
      .select(runSelection)
      .from(automationRuns)
      .where(
        and(
          eq(automationRuns.id, input.runId),
          eq(automationRuns.automationId, input.automationId),
          eq(automationRuns.orgId, input.orgId),
        ),
      )
      .limit(1),
  ]);
  assertAutomationsPermission(membership, "automations.read");
  if (!automation) {
    throw new AutomationError("AUTOMATION_NOT_FOUND");
  }

  if (!row) {
    throw new AutomationError("RUN_NOT_FOUND");
  }

  return toRun(row);
}
