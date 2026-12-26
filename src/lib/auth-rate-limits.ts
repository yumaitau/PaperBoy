import { createHash } from "node:crypto";
import { lte, sql } from "drizzle-orm";
import { db } from "@/db";
import { authRateLimits } from "@/db/schema";

/**
 * Counts sign-in and other auth requests per client in D1.
 *
 * Better Auth's default store is a map in memory, but Cloudflare runs many
 * isolates and each would grant its own allowance. One upsert both checks and
 * counts, so concurrent guesses cannot slip past a stale read.
 */

type Rule = { max: number; window: number };
type Decision = { allowed: boolean; retryAfter: number | null };

/** The key contains the client address; only a digest needs to be stored. */
function storedKey(key: string): string {
  return createHash("sha256").update(key, "utf8").digest("hex");
}

const MAX_FALLBACK_ENTRIES = 10_000;
const fallback = new Map<string, { count: number; expiresAt: number }>();

/** Per-isolate counting, for when the D1 table is missing or unreachable. */
function consumeInMemory(key: string, rule: Rule, now: number): Decision {
  const current = fallback.get(key);
  const active = current && current.expiresAt > now ? current : null;
  if (active && active.count >= rule.max) {
    return { allowed: false, retryAfter: Math.ceil((active.expiresAt - now) / 1000) };
  }
  if (!active && fallback.size >= MAX_FALLBACK_ENTRIES) fallback.clear();
  fallback.set(key, {
    count: (active?.count ?? 0) + 1,
    expiresAt: active?.expiresAt ?? now + rule.window * 1000,
  });
  return { allowed: true, retryAfter: null };
}

export async function consumeAuthRateLimit(
  rawKey: string,
  rule: Rule,
  now = Date.now(),
): Promise<Decision> {
  const key = storedKey(rawKey);
  const expiresAt = now + rule.window * 1000;
  const expired = sql`${authRateLimits.expiresAt} <= ${now}`;
  try {
    const [counted] = await db
      .insert(authRateLimits)
      .values({ count: 1, expiresAt, key })
      .onConflictDoUpdate({
        set: {
          count: sql`case when ${expired} then 1 else ${authRateLimits.count} + 1 end`,
          expiresAt: sql`case when ${expired} then ${expiresAt} else ${authRateLimits.expiresAt} end`,
        },
        // A blocked client changes nothing, so an attack costs no writes.
        setWhere: sql`${expired} or ${authRateLimits.count} < ${rule.max}`,
        target: authRateLimits.key,
      })
      .returning({ count: authRateLimits.count });
    return counted
      ? { allowed: true, retryAfter: null }
      : { allowed: false, retryAfter: rule.window };
  } catch {
    console.error(
      "PaperBoy could not record an auth rate limit in D1; counting in memory.",
    );
    return consumeInMemory(key, rule, now);
  }
}

/** Remove finished windows. Runs from the per-minute cron. */
export async function deleteExpiredAuthRateLimits(now = Date.now()): Promise<void> {
  await db.delete(authRateLimits).where(lte(authRateLimits.expiresAt, now));
}
