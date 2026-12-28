import { createHash } from "node:crypto";
import { and, eq, lte, sql } from "drizzle-orm";
import { db } from "@/db";
import { authRateLimits, sessions, verifications } from "@/db/schema";

/**
 * Counts sign-in and other auth requests per client in D1.
 *
 * Better Auth's default store is a map in memory, but Cloudflare runs many
 * isolates and each would grant its own allowance. One upsert both checks and
 * counts, so concurrent guesses cannot slip past a stale read.
 */

type Rule = { max: number; window: number };
type Decision = { allowed: boolean; retryAfter: number | null };

/**
 * Endpoints where guessing matters. Better Auth gives them a small allowance;
 * everything else gets a generous one that only needs counting in memory.
 */
const GUARDED_PREFIXES = [
  "/change-email",
  "/change-password",
  "/email-otp",
  "/forget-password",
  "/request-password-reset",
  "/send-verification-email",
  "/sign-in",
  "/sign-up",
  "/two-factor",
];
const MAX_GUARDED_ALLOWANCE = 10;

/**
 * Better Auth's key is `address|path`, and its strict rules match any path with
 * the prefix. Count per prefix, so made-up paths neither earn a caller a fresh
 * allowance nor add rows. Only a digest is stored: the key names a client.
 */
function storedKey(rawKey: string): string {
  const separator = rawKey.indexOf("|");
  const path = rawKey.slice(separator + 1);
  const prefix = GUARDED_PREFIXES.find((guarded) => path.startsWith(guarded)) ?? "other";
  return createHash("sha256")
    .update(`${rawKey.slice(0, separator)}|${prefix}`, "utf8")
    .digest("hex");
}

const MAX_FALLBACK_ENTRIES = 10_000;
const counts = new Map<string, { count: number; expiresAt: number }>();

/** Per-isolate counting: for generous limits, and while the D1 table is unavailable. */
function consumeInMemory(key: string, rule: Rule, now: number): Decision {
  const current = counts.get(key);
  const active = current && current.expiresAt > now ? current : null;
  if (active && active.count >= rule.max) {
    return { allowed: false, retryAfter: Math.ceil((active.expiresAt - now) / 1000) };
  }
  if (!active && counts.size >= MAX_FALLBACK_ENTRIES) counts.clear();
  counts.set(key, {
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
  if (rule.max > MAX_GUARDED_ALLOWANCE) return consumeInMemory(rawKey, rule, now);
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

/** Ask for the second factor again on every device that was trusted for a while. */
export async function forgetTrustedDevices(userId: string): Promise<void> {
  await db
    .delete(verifications)
    .where(
      and(
        eq(verifications.value, userId),
        // A range, so that the index finds them.
        sql`${verifications.identifier} >= 'trust-device-' and ${verifications.identifier} < 'trust-device.'`,
      ),
    );
}

/**
 * Remove sessions and passkey or two-factor challenges that have run out. Better
 * Auth removes a session only when its cookie turns up again, which for most is
 * never, and each keeps an IP address and a browser. Anyone can start a challenge.
 */
export async function deleteExpiredSignIns(now = new Date()): Promise<void> {
  await db.batch([
    db.delete(sessions).where(lte(sessions.expiresAt, now)),
    db.delete(verifications).where(lte(verifications.expiresAt, now)),
  ]);
}
