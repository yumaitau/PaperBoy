import { and, count, eq, inArray, isNotNull, sql } from "drizzle-orm";
import { db } from "@/db";
import { apiKeys, messages, orgMembers } from "@/db/schema";
import { ApiKeyError } from "@/lib/api-keys";
import { AuthorizationError, rolesWithPermission } from "@/lib/authorization";
import { manyMessageEventStatements } from "@/lib/message-events";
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

/** Cancelling rewrites the whole email, and D1 gives one statement 30 seconds. */
const CANCELLED_AT_ONCE = 500;

/**
 * Cancel what a revoked key still has waiting. Revoking alone does not: emails that an
 * app has scheduled should survive a change of its key. But whoever stole one can
 * schedule mail up to a year ahead. Returns how many were cancelled.
 */
export async function cancelEmailsOfRevokedKey(input: {
  actorUserId: string;
  apiKeyId: string;
  atOnce?: number;
  orgId: string;
}): Promise<number> {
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
  const waiting = db
    .select({ id: messages.id })
    .from(messages)
    .where(and(ofRevokedKey, eq(messages.status, "queued")))
    .limit(input.atOnce ?? CANCELLED_AT_ONCE);
  const [[allowed], [key], first] = await db.batch([
    db.select({ id: orgMembers.id }).from(orgMembers).where(actor).limit(1),
    db.select({ id: apiKeys.id }).from(apiKeys).where(revokedKey).limit(1),
    waiting,
    // One that is with the provider this moment may be put off, and must not go then.
    putNoneBack(),
  ]);
  if (!allowed) throw new AuthorizationError("apiKeys.revoke");
  if (!key) throw new ApiKeyError("KEY_NOT_FOUND");

  let total = 0;
  for (let ids = first.map(({ id }) => id); ids.length > 0; ) {
    const now = new Date();
    const [cancelled, , , , next] = await db.batch([
      db
        .update(messages)
        .set({ cancelledAt: now, status: "cancelled", updatedAt: now })
        .where(
          and(
            ofRevokedKey,
            eq(messages.status, "queued"),
            sql`${messages.id} in (select value from json_each(${JSON.stringify(ids)}))`,
          ),
        )
        .returning({ id: messages.id }),
      ...manyMessageEventStatements({
        createdAt: now,
        messageIds: ids,
        onlyIf: sql`${messages.status} = 'cancelled' and ${messages.cancelledAt} = ${now.getTime()}`,
        type: "cancelled",
      }),
      putNoneBack(),
      waiting,
    ]);
    total += cancelled.length;
    ids = next.map(({ id }) => id);
  }
  return total;

  function putNoneBack() {
    return db
      .update(messages)
      .set({ lastErrorCode: BROADCAST_DELETED })
      .where(and(ofRevokedKey, eq(messages.status, "sending")));
  }
}
