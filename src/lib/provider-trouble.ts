import { and, desc, eq, gt, gte, inArray, lt, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import { db } from "@/db";
import { messages } from "@/db/schema";

/**
 * What an email carries when the provider cannot be reached, or refuses the account or
 * the sender's domain. The next email would fare no better, whoever it is for.
 */
export const PROVIDER_CODES = [
  "aws_ses_account_rejected",
  "aws_ses_connection_error",
  "aws_ses_temporary_error",
  "cloudflare_email_unavailable",
  // The deployment has lost the binding or the keys that it had.
  "provider_configuration_error",
  ...[
    "internal_server_error",
    "not_ready",
    "sender_domain_not_available",
    "sender_domain_not_configured",
    "sender_not_verified",
    "service_unavailable",
  ].map((code) => `cloudflare_e_${code}`),
];

const HOUR = 60 * 60_000;
/** For how long a failure that nothing has followed is still news. */
const RECENT_MS = 6 * HOUR;

/**
 * A live email that the provider would not take lately, if none has gone since. Only
 * live ones carry these codes. When an email was last due tells how old the news is,
 * and not when it was written, which for a scheduled one can be months ago.
 */
export function stuckAtProviderQuery(now: number) {
  const gone = alias(messages, "gone");
  const lastGone = db
    .select({ due: gone.nextAttemptAt })
    .from(gone)
    .where(
      and(
        eq(gone.status, "sent"),
        eq(gone.environment, "live"),
        gt(gone.nextAttemptAt, new Date(now - RECENT_MS)),
      ),
    )
    .orderBy(desc(gone.nextAttemptAt))
    .limit(1);
  return db
    .select({ id: messages.id })
    .from(messages)
    .where(
      and(
        inArray(messages.lastErrorCode, PROVIDER_CODES),
        or(
          // Once can be a hiccup. The longest wait between two attempts is two hours.
          and(
            eq(messages.status, "queued"),
            gte(messages.attemptCount, 2),
            lt(messages.nextAttemptAt, new Date(now + 3 * HOUR)),
          ),
          and(eq(messages.status, "failed"), gt(messages.nextAttemptAt, new Date(now - RECENT_MS))),
        ),
        // Others that were due in the same minute may have gone a little earlier.
        sql`${messages.lastAttemptAt} - 60000 > coalesce(${lastGone}, 0)`,
      ),
    )
    .limit(1);
}
