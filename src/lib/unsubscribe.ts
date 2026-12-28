import { and, eq, inArray, sql } from "drizzle-orm";
import { db } from "@/db";
import { contacts, emailSuppressions } from "@/db/schema";
import { readUnsubscribeToken } from "@/lib/unsubscribe-core";

export class UnsubscribeError extends Error {
  readonly code = "INVALID_TOKEN";

  constructor() {
    super("The unsubscribe link is invalid.");
    this.name = "UnsubscribeError";
  }
}

export type UnsubscribeResult = {
  replayed: boolean;
  unsubscribedAt: Date;
};

export async function unsubscribe(input: {
  key?: Buffer;
  now?: Date;
  token: string;
}): Promise<UnsubscribeResult> {
  const link = readUnsubscribeToken({ key: input.key, token: input.token });
  if (!link) throw new UnsubscribeError();
  const now = input.now ?? new Date();
  if (!Number.isFinite(now.getTime())) {
    throw new RangeError("Unsubscribe timestamp must be a valid date.");
  }

  const [contact] = await db
    .select({
      email: contacts.email,
      orgId: contacts.orgId,
      unsubscribedAt: contacts.unsubscribedAt,
    })
    .from(contacts)
    .where(eq(contacts.id, link.contactId))
    .limit(1);
  // The contact may have been deleted, or given a new address, since the mail
  // was sent. Opt out the address that was mailed as well as the current one.
  const orgId = contact?.orgId ?? link.mailed?.orgId;
  const emails = [...new Set([contact?.email, link.mailed?.email])].filter(
    (email) => email !== undefined,
  );
  if (!orgId || emails.length === 0) throw new UnsubscribeError();

  // Contact state and the suppressions commit together. coalesce() keeps the
  // first unsubscribe time, so a concurrent duplicate is harmless.
  const [updatedContacts, [suppression]] = await db.batch([
    db
      .update(contacts)
      .set({
        unsubscribedAt: sql`coalesce(${contacts.unsubscribedAt}, ${now.getTime()})`,
        updatedAt: sql`case when ${contacts.unsubscribedAt} is null then ${now.getTime()} else ${contacts.updatedAt} end`,
      })
      .where(and(eq(contacts.orgId, orgId), inArray(contacts.email, emails)))
      .returning({ id: contacts.id, unsubscribedAt: contacts.unsubscribedAt }),
    db
      .insert(emailSuppressions)
      .values(
        emails.map((email) => ({
          createdAt: now,
          email,
          orgId,
          reason: "unsubscribed" as const,
          updatedAt: now,
        })),
      )
      .onConflictDoUpdate({
        set: {
          reason: sql`case
            when ${emailSuppressions.reason} = 'complained' then 'complained'
            when ${emailSuppressions.reason} = 'bounced' then 'bounced'
            else 'unsubscribed'
          end`,
          updatedAt: sql`case
            when ${emailSuppressions.reason} in ('complained', 'bounced', 'unsubscribed') then ${emailSuppressions.updatedAt}
            else ${now.getTime()}
          end`,
        },
        target: [emailSuppressions.orgId, emailSuppressions.email],
      })
      .returning({ updatedAt: emailSuppressions.updatedAt }),
  ]);

  if (contact?.unsubscribedAt) {
    return { replayed: true, unsubscribedAt: contact.unsubscribedAt };
  }
  const stored = updatedContacts.find((row) => row.id === link.contactId);
  const unsubscribedAt = stored?.unsubscribedAt ?? suppression?.updatedAt ?? now;
  return {
    replayed: unsubscribedAt.getTime() !== now.getTime(),
    unsubscribedAt,
  };
}
