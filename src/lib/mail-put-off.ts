import { eq, sql } from "drizzle-orm";
import { db } from "@/db";
import { jobHeartbeats } from "@/db/schema";

const KEY = "paperboy:inbound:put-off";

/**
 * Senders try again within minutes at first, so a passing fault is no alarm. It has to
 * happen again after this long: a sender that never came back proves nothing.
 */
const HICCUP_MS = 15 * 60_000;
/** Longer than the wait between two tries of any common mail server. */
const FORGOTTEN_AFTER_MS = 24 * 60 * 60_000;

/** Received mail was refused for now. Remember since when, until some is accepted. */
export async function rememberMailPutOff(now = Date.now()): Promise<void> {
  const expiresAt = now + FORGOTTEN_AFTER_MS;
  await db
    .insert(jobHeartbeats)
    .values({ expiresAt, key: KEY, value: String(now) })
    .onConflictDoUpdate({
      set: {
        expiresAt,
        value: sql`iif(${jobHeartbeats.expiresAt} > ${now}, ${jobHeartbeats.value}, ${String(now)})`,
      },
      target: jobHeartbeats.key,
    });
}

export async function forgetMailPutOff(): Promise<void> {
  await db.delete(jobHeartbeats).where(eq(jobHeartbeats.key, KEY));
}

export const mailPutOffQuery = (now: number) =>
  db
    .select({ since: jobHeartbeats.value })
    .from(jobHeartbeats)
    .where(
      sql`${jobHeartbeats.key} = ${KEY} and ${jobHeartbeats.expiresAt} > ${now}
        and ${jobHeartbeats.expiresAt} - ${FORGOTTEN_AFTER_MS} - cast(${jobHeartbeats.value} as integer) >= ${HICCUP_MS}`,
    )
    .limit(1);
