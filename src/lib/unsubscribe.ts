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

  // Both writes are idempotent (coalesce keeps the first unsubscribe time; the
  // suppression upsert never downgrades bounced/complained), so a concurrent
  // unsubscribe needs no lock. The batch keeps contact and suppression in step.
  await db.batch([
    db
      .update(contacts)
      .set({
        unsubscribedAt: sql`coalesce(${contacts.unsubscribedAt}, ${now.getTime()})`,
        updatedAt: now,
      })
      .where(
        and(
          eq(contacts.orgId, target.orgId),
          eq(contacts.email, target.email),
        ),
      ),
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
          updatedAt: now,
        },
        target: [emailSuppressions.orgId, emailSuppressions.email],
      }),
  ]);

  return {
    replayed: target.unsubscribedAt !== null,
    unsubscribedAt: target.unsubscribedAt ?? now,
  };
}
