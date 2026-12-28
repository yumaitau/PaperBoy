import { and, eq, gt, gte, inArray, lt, notExists, or, sql } from "drizzle-orm";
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

/** A recent email, always a live one, that the provider would not take, if none has gone since. */
export function stuckAtProviderQuery(now: number) {
  const later = alias(messages, "later");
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
          and(eq(messages.status, "failed"), gt(messages.createdAt, new Date(now - 6 * HOUR))),
        ),
        notExists(
          db
            .select({ one: sql`1` })
            .from(later)
            .where(
              and(
                eq(later.status, "sent"),
                eq(later.environment, "live"),
                gte(later.createdAt, messages.createdAt),
              ),
            ),
        ),
      ),
    )
    .limit(1);
}
