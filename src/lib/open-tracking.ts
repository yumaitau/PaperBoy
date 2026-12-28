import { and, eq, inArray, sql } from "drizzle-orm";
import { db } from "@/db";
import { orgMembers, orgs } from "@/db/schema";
import {
  isOrgRole,
  requirePermission,
  rolesWithPermission,
  type OrgPermission,
} from "@/lib/authorization";
import { MessageEventError } from "@/lib/message-event-core";
import { recordMessageEvent } from "@/lib/message-events";
import { MessageStatusError } from "@/lib/message-status-core";
import {
  openTrackingPublicUrl,
  OpenTrackingSettingsError,
  parseOpenTrackingSigningKey,
  parseUpdateOpenTrackingInput,
  verifyOpenTrackingSignature,
  type OpenTrackingSettings,
} from "@/lib/open-tracking-core";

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

function assertOrganizationPermission(
  membership: { role: string } | undefined,
  permission: OrgPermission,
): void {
  if (!membership || !isOrgRole(membership.role)) {
    throw new OpenTrackingSettingsError("MEMBERSHIP_REQUIRED");
  }
  requirePermission(membership.role, permission);
}

async function requireOrganizationPermission(input: {
  actorUserId: string;
  orgId: string;
  permission: OrgPermission;
}): Promise<void> {
  const [membership] = await membershipQuery(input);
  assertOrganizationPermission(membership, input.permission);
}

export async function getOpenTrackingSettings(input: {
  actorUserId: string;
  orgId: string;
}): Promise<OpenTrackingSettings> {
  const [row] = await db
    .select({
      enabled: orgs.openTrackingEnabled,
      role: orgMembers.role,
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
    throw new OpenTrackingSettingsError("MEMBERSHIP_REQUIRED");
  }
  requirePermission(row.role, "openTracking.read");
  return {
    enabled: row.enabled,
    updatedAt: row.updatedAt,
  };
}

export async function updateOpenTrackingSettings(input: {
  actorUserId: string;
  now?: Date;
  orgId: string;
  payload: unknown;
}): Promise<OpenTrackingSettings> {
  let changes: ReturnType<typeof parseUpdateOpenTrackingInput>;
  try {
    changes = parseUpdateOpenTrackingInput(input.payload);
    if (changes.enabled) {
      parseOpenTrackingSigningKey();
      openTrackingPublicUrl();
    }
  } catch (error) {
    await requireOrganizationPermission({
      actorUserId: input.actorUserId,
      orgId: input.orgId,
      permission: "openTracking.manage",
    });
    throw error;
  }

  const now = input.now ?? new Date();
  const [[membership], [updated]] = await db.batch([
    membershipQuery(input),
    db
      .update(orgs)
      .set({ openTrackingEnabled: changes.enabled, updatedAt: now })
      .where(
        and(
          eq(orgs.id, input.orgId),
          sql`exists (select 1 from ${orgMembers}
            where ${orgMembers.orgId} = ${input.orgId}
              and ${orgMembers.userId} = ${input.actorUserId}
              and ${inArray(orgMembers.role, rolesWithPermission("openTracking.manage"))})`,
        ),
      )
      .returning({
        enabled: orgs.openTrackingEnabled,
        updatedAt: orgs.updatedAt,
      }),
  ]);
  assertOrganizationPermission(membership, "openTracking.manage");
  if (!updated) throw new OpenTrackingSettingsError("MEMBERSHIP_REQUIRED");
  return updated;
}

export async function recordOpenTrackingHit(input: {
  messageId: string;
  signature: string;
}): Promise<boolean> {
  if (!verifyOpenTrackingSignature(input)) return false;
  try {
    await recordMessageEvent({
      data: {},
      messageId: input.messageId,
      type: "opened",
    });
    return true;
  } catch (error) {
    if (
      error instanceof MessageStatusError ||
      error instanceof MessageEventError
    ) {
      return false;
    }
    throw error;
  }
}
