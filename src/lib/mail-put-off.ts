import { sql } from "drizzle-orm";
import { db } from "@/db";
import { jobHeartbeats, receivedEmailAttachments } from "@/db/schema";
import { AttachmentStorageError } from "@/lib/attachment-storage";

const KEY = "paperboy:inbound:put-off";
/** Kept apart, as mail without files goes on arriving while their storage is down. */
const FILES_KEY = `${KEY}:files`;

/**
 * Senders try again within minutes at first, so a passing fault is no alarm. It has to
 * happen again after this long: a sender that never came back proves nothing.
 */
const HICCUP_MS = 15 * 60_000;
/** Longer than the wait between two tries of any common mail server. */
const FORGOTTEN_AFTER_MS = 24 * 60 * 60_000;

/** Received mail was refused for now. Remember since when, until some is accepted. */
export async function rememberMailPutOff(error: unknown, now = Date.now()): Promise<void> {
  const key = error instanceof AttachmentStorageError ? FILES_KEY : KEY;
  const expiresAt = now + FORGOTTEN_AFTER_MS;
  await db
    .insert(jobHeartbeats)
    .values({ expiresAt, key, value: String(now) })
    .onConflictDoUpdate({
      set: {
        expiresAt,
        value: sql`iif(${jobHeartbeats.expiresAt} > ${now}, ${jobHeartbeats.value}, ${String(now)})`,
      },
      target: jobHeartbeats.key,
    });
}

/** This email was stored. Only one with files shows that those can be stored too. */
export async function forgetMailPutOff(receivedEmailId: string): Promise<void> {
  await db.delete(jobHeartbeats).where(
    sql`${jobHeartbeats.key} = ${KEY} or (${jobHeartbeats.key} = ${FILES_KEY} and exists (
      select 1 from ${receivedEmailAttachments}
      where ${receivedEmailAttachments.receivedEmailId} = ${receivedEmailId}))`,
  );
}

export const mailPutOffQuery = (now: number) =>
  db
    .select({ since: jobHeartbeats.value })
    .from(jobHeartbeats)
    .where(
      sql`${jobHeartbeats.key} in (${KEY}, ${FILES_KEY}) and ${jobHeartbeats.expiresAt} > ${now}
        and ${jobHeartbeats.expiresAt} - ${FORGOTTEN_AFTER_MS} - cast(${jobHeartbeats.value} as integer) >= ${HICCUP_MS}`,
    )
    .limit(1);
