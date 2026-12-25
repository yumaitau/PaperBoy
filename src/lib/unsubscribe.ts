import { and, eq, sql } from "drizzle-orm";
import { db } from "@/db";
import { contacts, emailSuppressions } from "@/db/schema";
import { verifyUnsubscribeToken } from "@/lib/unsubscribe-core";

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
  const contactId = verifyUnsubscribeToken({ key: input.key, token: input.token });
  if (!contactId) throw new UnsubscribeError();
  const now = input.now ?? new Date();
  if (!Number.isFinite(now.getTime())) {
    throw new RangeError("Unsubscribe timestamp must be a valid date.");
  }

  const [target] = await db
    .select({
      email: contacts.email,
      orgId: contacts.orgId,
      unsubscribedAt: contacts.unsubscribedAt,
    })
    .from(contacts)
    .where(eq(contacts.id, contactId))
    .limit(1);
  if (!target) throw new UnsubscribeError();

  // Contact state and the suppression commit together. coalesce() keeps the
  // first unsubscribe time, so a concurrent duplicate is harmless.
  const [updatedContacts] = await db.batch([
    db
      .update(contacts)
      .set({
        unsubscribedAt: sql`coalesce(${contacts.unsubscribedAt}, ${now.getTime()})`,
        updatedAt: sql`case when ${contacts.unsubscribedAt} is null then ${now.getTime()} else ${contacts.updatedAt} end`,
      })
      .where(
        and(
          eq(contacts.orgId, target.orgId),
          eq(contacts.email, target.email),
        ),
      )
      .returning({ id: contacts.id, unsubscribedAt: contacts.unsubscribedAt }),
    db
      .insert(emailSuppressions)
      .values({
        createdAt: now,
        email: target.email,
        orgId: target.orgId,
        reason: "unsubscribed",
        updatedAt: now,
      })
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
      }),
  ]);

  if (target.unsubscribedAt) {
    return { replayed: true, unsubscribedAt: target.unsubscribedAt };
  }
  const stored = updatedContacts.find((row) => row.id === contactId);
  const unsubscribedAt = stored?.unsubscribedAt ?? now;
  return {
    replayed: unsubscribedAt.getTime() !== now.getTime(),
    unsubscribedAt,
  };
}
