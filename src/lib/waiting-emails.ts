import { and, count, eq, inArray, isNotNull, sql } from "drizzle-orm";
import { db } from "@/db";
import { apiKeys, messages, orgMembers } from "@/db/schema";
import { ApiKeyError } from "@/lib/api-keys";
import { AuthorizationError, rolesWithPermission } from "@/lib/authorization";
import { BROADCAST_DELETED } from "@/lib/message-status-core";

/** How many emails each API key has queued or scheduled that have not gone yet. */
export async function waitingEmailsByKey(input: { orgId: string }): Promise<Map<string, number>> {
  const rows = await db
    .select({ apiKeyId: messages.apiKeyId, emails: count() })
    .from(messages)
    .where(
      and(
        eq(messages.orgId, input.orgId),
        eq(messages.status, "queued"),
        isNotNull(messages.apiKeyId),
      ),
    )
    .groupBy(messages.apiKeyId);
  return new Map(rows.map(({ apiKeyId, emails }) => [apiKeyId!, emails]));
}

/**
 * Cancel what a revoked key still has waiting. Revoking alone does not: emails that an
 * app has scheduled should survive a change of its key. But whoever stole one can
 * schedule mail up to a year ahead. Returns how many were cancelled.
 */
export async function cancelEmailsOfRevokedKey(input: {
  actorUserId: string;
  apiKeyId: string;
  now?: Date;
  orgId: string;
}): Promise<number> {
  const now = input.now ?? new Date();
  const actor = and(
    eq(orgMembers.orgId, input.orgId),
    eq(orgMembers.userId, input.actorUserId),
    inArray(orgMembers.role, rolesWithPermission("apiKeys.revoke")),
  );
  const revokedKey = and(
    eq(apiKeys.id, input.apiKeyId),
    eq(apiKeys.orgId, input.orgId),
    isNotNull(apiKeys.revokedAt),
  );
  const ofRevokedKey = and(
    eq(messages.orgId, input.orgId),
    eq(messages.apiKeyId, input.apiKeyId),
    sql`exists (select 1 from ${apiKeys} where ${revokedKey})`,
    sql`exists (select 1 from ${orgMembers} where ${actor})`,
  );
  const [[allowed], [key], cancelled] = await db.batch([
    db.select({ id: orgMembers.id }).from(orgMembers).where(actor).limit(1),
    db.select({ id: apiKeys.id }).from(apiKeys).where(revokedKey).limit(1),
    db
      .update(messages)
      .set({ cancelledAt: now, status: "cancelled", updatedAt: now })
      .where(and(ofRevokedKey, eq(messages.status, "queued")))
      .returning({ id: messages.id }),
    // One that is with the provider this moment may be put off, and must not go then.
    db
      .update(messages)
      .set({ lastErrorCode: BROADCAST_DELETED })
      .where(and(ofRevokedKey, eq(messages.status, "sending"))),
  ]);
  if (!allowed) throw new AuthorizationError("apiKeys.revoke");
  if (!key) throw new ApiKeyError("KEY_NOT_FOUND");
  return cancelled.length;
}
