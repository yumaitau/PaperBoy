import { and, eq } from "drizzle-orm";
import { db } from "@/db";
import { domains, orgMembers } from "@/db/schema";
import {
  ClickTrackingError,
  parseTrackingSubdomain,
  parseUpdateDomainClickTrackingInput,
  verifyClickTrackingSignature,
} from "@/lib/click-tracking-core";
import {
  openTrackingPublicUrl,
  parseOpenTrackingSigningKey,
} from "@/lib/open-tracking-core";
import { isOrgRole, requirePermission } from "@/lib/authorization";
import { MessageEventError } from "@/lib/message-event-core";
import { recordMessageEvent } from "@/lib/message-events";
import { MessageStatusError } from "@/lib/message-status-core";

const DOMAIN_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export type DomainClickTrackingSettings = {
  enabled: boolean;
  trackingSubdomain: string | null;
  updatedAt: Date;
};

async function requireDomainPermission(input: {
  actorUserId: string;
  orgId: string;
  permission: "domains.read" | "domains.verify";
}): Promise<void> {
  const [membership] = await db
    .select({ role: orgMembers.role })
    .from(orgMembers)
    .where(
      and(
        eq(orgMembers.orgId, input.orgId),
        eq(orgMembers.userId, input.actorUserId),
      ),
    )
    .limit(1);
  if (!membership || !isOrgRole(membership.role)) {
    throw new ClickTrackingError("MEMBERSHIP_REQUIRED");
  }
  requirePermission(membership.role, input.permission);
}

export async function getDomainClickTracking(input: {
  actorUserId: string;
  domainId: string;
  orgId: string;
}): Promise<DomainClickTrackingSettings> {
  const validDomainId = DOMAIN_ID_PATTERN.test(input.domainId);
  const [row] = await db
    .select({
      domainId: domains.id,
      enabled: domains.clickTrackingEnabled,
      role: orgMembers.role,
      trackingSubdomain: domains.clickTrackingSubdomain,
      updatedAt: domains.updatedAt,
    })
    .from(orgMembers)
    .leftJoin(
      domains,
      and(
        eq(domains.orgId, orgMembers.orgId),
        eq(domains.id, validDomainId ? input.domainId : ""),
      ),
    )
    .where(
      and(
        eq(orgMembers.orgId, input.orgId),
        eq(orgMembers.userId, input.actorUserId),
      ),
    )
    .limit(1);
  if (!row || !isOrgRole(row.role)) {
    throw new ClickTrackingError("MEMBERSHIP_REQUIRED");
  }
  requirePermission(row.role, "domains.read");
  if (!validDomainId || !row.domainId || !row.updatedAt) {
    throw new ClickTrackingError("NOT_FOUND");
  }
  return {
    enabled: row.enabled ?? false,
    trackingSubdomain: row.trackingSubdomain,
    updatedAt: row.updatedAt,
  };
}

export async function updateDomainClickTracking(input: {
  actorUserId: string;
  domainId: string;
  now?: Date;
  orgId: string;
  payload: unknown;
}): Promise<DomainClickTrackingSettings> {
  await requireDomainPermission({
    actorUserId: input.actorUserId,
    orgId: input.orgId,
    permission: "domains.verify",
  });
  if (!DOMAIN_ID_PATTERN.test(input.domainId)) {
    throw new ClickTrackingError("NOT_FOUND");
  }
  const changes = parseUpdateDomainClickTrackingInput(input.payload);
  const now = input.now ?? new Date();
  if (changes.enabled) {
    parseOpenTrackingSigningKey();
    openTrackingPublicUrl();
  }
  // Normalise once more before writing.
  const trackingSubdomain =
    changes.trackingSubdomain === null
      ? null
      : parseTrackingSubdomain(changes.trackingSubdomain);
  const [updated] = await db
    .update(domains)
    .set({
      clickTrackingEnabled: changes.enabled,
      clickTrackingSubdomain: trackingSubdomain,
      updatedAt: now,
    })
    .where(
      and(eq(domains.id, input.domainId), eq(domains.orgId, input.orgId)),
    )
    .returning({
      enabled: domains.clickTrackingEnabled,
      trackingSubdomain: domains.clickTrackingSubdomain,
      updatedAt: domains.updatedAt,
    });
  if (!updated) throw new ClickTrackingError("NOT_FOUND");
  return {
    enabled: updated.enabled ?? false,
    trackingSubdomain: updated.trackingSubdomain,
    updatedAt: updated.updatedAt,
  };
}

export async function recordClickTrackingHit(input: {
  messageId: string;
  signature: string;
  targetUrl: string;
}): Promise<boolean> {
  if (
    !verifyClickTrackingSignature({
      messageId: input.messageId,
      signature: input.signature,
      targetUrl: input.targetUrl,
    })
  ) {
    return false;
  }
  try {
    await recordMessageEvent({
      data: { url: input.targetUrl },
      messageId: input.messageId,
      type: "clicked",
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
