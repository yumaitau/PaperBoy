import { and, eq, inArray, isNotNull, sql, type SQL } from "drizzle-orm";
import { db } from "@/db";
import { broadcastRecipients, broadcasts, contacts, messages } from "@/db/schema";
import { BROADCAST_DELETED } from "@/lib/message-status-core";

/**
 * Take people who opted out off the broadcasts that are still to reach them,
 * before their contacts are deleted. The opt-out is kept with the contact, and a
 * broadcast has its own list of addresses, so they would otherwise be mailed. The
 * same goes for emails that it has passed on and that still wait for the provider.
 * Run both in the batch that deletes the contacts, before that, with its condition.
 */
export function suppressBeforeDeleting(condition: SQL | undefined, now = new Date()) {
  const optedOut = and(condition, isNotNull(contacts.unsubscribedAt));
  const listed = db.select({ id: contacts.id }).from(contacts).where(optedOut);
  // The organisation's own contact speaks for its address in every broadcast, and one
  // of an audience in those to it, also if the list was imported again since.
  const addressed = sql`(select recipient.id from ${contacts}
    join ${broadcasts} on ${broadcasts.orgId} = ${contacts.orgId}
      and ${broadcasts.status} in ('scheduled', 'running', 'paused')
    join ${broadcastRecipients} as recipient
      on recipient.broadcast_id = ${broadcasts.id} and recipient.email = ${contacts.email}
    where (${contacts.audienceId} is null or ${contacts.audienceId} = ${broadcasts.sourceAudienceId})
      and ${optedOut})`;
  const theirs = sql`exists (select 1 from ${broadcastRecipients} as recipient
    join ${broadcasts} on ${broadcasts.id} = recipient.broadcast_id
    join ${contacts} on ${contacts.orgId} = ${messages.orgId}
      and (${contacts.id} = recipient.contact_id or (${contacts.email} = recipient.email
        and (${contacts.audienceId} is null or ${contacts.audienceId} = ${broadcasts.sourceAudienceId})))
    where recipient.message_id = ${messages.id} and ${optedOut})`;
  const planned = db
    .update(broadcastRecipients)
    .set({ processedAt: now, status: "suppressed", updatedAt: now })
    .where(
      and(
        // Also one whose email is being made just now. Its worker finds the lease gone.
        inArray(broadcastRecipients.status, ["pending", "processing"]),
        sql`(${inArray(broadcastRecipients.contactId, listed)} or ${broadcastRecipients.id} in ${addressed})`,
      ),
    );
  const waiting = db
    .update(messages)
    // The worker cancels what carries this, also if the provider puts it off just now.
    .set({ lastErrorCode: BROADCAST_DELETED })
    .where(and(inArray(messages.status, ["queued", "sending"]), theirs));
  return [planned, waiting] as const;
}
