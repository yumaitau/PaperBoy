import { and, count, eq, inArray, lt } from "drizzle-orm";
import { db } from "@/db";
import { messages } from "@/db/schema";

/** What an email carries that waits because the provider takes no more today. */
const DAILY_LIMIT_CODES = ["aws_ses_daily_quota_deferred", "cloudflare_e_daily_limit_exceeded"];

/** Held mail is tried again within the hour. What is due later was moved there by somebody. */
const TRIED_AGAIN_MS = 2 * 60 * 60_000;

/** Emails that wait for a new day at the provider. */
export const heldByDailyLimit = (now: number) =>
  and(
    eq(messages.status, "queued"),
    lt(messages.nextAttemptAt, new Date(now + TRIED_AGAIN_MS)),
    inArray(messages.lastErrorCode, DAILY_LIMIT_CODES),
  );

export async function countHeldByDailyLimit(input: { now?: number; orgId: string }): Promise<number> {
  const [row] = await db
    .select({ emails: count() })
    .from(messages)
    .where(and(eq(messages.orgId, input.orgId), heldByDailyLimit(input.now ?? Date.now())));
  return row?.emails ?? 0;
}
