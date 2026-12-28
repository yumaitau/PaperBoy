import { and, eq, inArray, isNotNull, sql, type SQL } from "drizzle-orm";
import { db } from "@/db";
import { broadcastRecipients, broadcasts, contacts } from "@/db/schema";

/**
 * Take people who opted out off the broadcasts that are still to reach them,
 * before their contacts are deleted. The opt-out is kept with the contact, and a
 * broadcast has its own list of addresses, so they would otherwise be mailed.
 * Run it in the batch that deletes the contacts, before that, with its condition.
 */
export function suppressBeforeDeleting(condition: SQL | undefined, now = new Date()) {
  const optedOut = and(condition, isNotNull(contacts.unsubscribedAt));
  const listed = db.select({ id: contacts.id }).from(contacts).where(optedOut);
  // The organisation's own contact speaks for its address in every broadcast.
  const addressed = sql`(select recipient.id from ${contacts}
    join ${broadcasts} on ${broadcasts.orgId} = ${contacts.orgId}
      and ${broadcasts.status} in ('scheduled', 'running', 'paused')
    join ${broadcastRecipients} as recipient
      on recipient.broadcast_id = ${broadcasts.id} and recipient.email = ${contacts.email}
    where ${contacts.audienceId} is null and ${optedOut})`;
  return db
    .update(broadcastRecipients)
    .set({ processedAt: now, status: "suppressed", updatedAt: now })
    .where(
      and(
        eq(broadcastRecipients.status, "pending"),
        sql`(${inArray(broadcastRecipients.contactId, listed)} or ${broadcastRecipients.id} in ${addressed})`,
      ),
    );
}
