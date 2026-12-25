import { and, eq, gte, lt, sql } from "drizzle-orm";
import { db } from "@/db";
import {
  awsSesRateLimitStates,
  awsSesSendReservations,
} from "@/db/schema";
import {
  AWS_SES_MAX_INLINE_DELAY_MS,
  AWS_SES_QUOTA_REFRESH_MS,
  safeAwsSesDailyRecipients,
  safeAwsSesRecipientsPerSecond,
  type AwsSesQuotaGuard,
} from "@/lib/aws-ses-quota";

const RESERVATION_RETENTION_MS = 25 * 60 * 60 * 1_000;
const MAX_RESERVE_ATTEMPTS = 8;

/**
 * D1 quota guard. There are no row locks, so each attempt reads the scope's
 * `next_available_at`, computes the slot, and commits the reservation plus the
 * advanced state in one batch whose writes are guarded on the value it read
 * (compare-and-set). A concurrent reserver makes the guard miss; re-read and
 * retry. The clock is the Worker's `Date.now()` rather than the database's.
 */
export const postgresAwsSesQuotaGuard: AwsSesQuotaGuard = {
  async reserve(input) {
    if (!Number.isFinite(input.recipientCount) || input.recipientCount <= 0) {
      return { delayMs: 0, scheduledAt: new Date() };
    }
    await db
      .insert(awsSesRateLimitStates)
      .values({
        nextAvailableAt: input.now,
        scopeHash: input.scopeHash,
        updatedAt: input.now,
      })
      .onConflictDoNothing();

    for (let attempt = 0; attempt < MAX_RESERVE_ATTEMPTS; attempt += 1) {
      const databaseNow = new Date();
      const [state] = await db
        .select({ nextAvailableAt: awsSesRateLimitStates.nextAvailableAt })
        .from(awsSesRateLimitStates)
        .where(eq(awsSesRateLimitStates.scopeHash, input.scopeHash))
        .limit(1);
      if (!state) throw new Error("Amazon SES quota state is unavailable.");

      const existing = await findReservation(input.scopeHash, input.reservationKey);
      if (existing) {
        return {
          delayMs: Math.max(0, existing.scheduledAt.getTime() - databaseNow.getTime()),
          scheduledAt: existing.scheduledAt,
        };
      }

      await db.delete(awsSesSendReservations).where(
        and(
          eq(awsSesSendReservations.scopeHash, input.scopeHash),
          lt(
            awsSesSendReservations.scheduledAt,
            new Date(databaseNow.getTime() - RESERVATION_RETENTION_MS),
          ),
        ),
      );

      const observationBoundary = new Date(
        Math.min(input.snapshot.observedAt.getTime(), databaseNow.getTime()),
      );
      const [reserved] = await db
        .select({
          recipients: sql<number>`cast(coalesce(sum(${awsSesSendReservations.recipientCount}), 0) as integer)`,
        })
        .from(awsSesSendReservations)
        .where(
          and(
            eq(awsSesSendReservations.scopeHash, input.scopeHash),
            gte(awsSesSendReservations.scheduledAt, observationBoundary),
          ),
        );
      const dailyLimit = safeAwsSesDailyRecipients(input.snapshot);
      if (
        dailyLimit !== null &&
        input.snapshot.sentLast24Hours +
          Number(reserved?.recipients ?? 0) +
          input.recipientCount >
          dailyLimit
      ) {
        return {
          reason: "daily",
          retryAt: new Date(databaseNow.getTime() + AWS_SES_QUOTA_REFRESH_MS),
        };
      }

      const recipientsPerSecond = safeAwsSesRecipientsPerSecond(input.snapshot);
      const scheduledAt = new Date(
        Math.max(databaseNow.getTime(), state.nextAvailableAt.getTime()),
      );
      const delayMs = Math.max(0, scheduledAt.getTime() - databaseNow.getTime());
      if (delayMs > AWS_SES_MAX_INLINE_DELAY_MS) {
        return { reason: "rate", retryAt: scheduledAt };
      }
      const nextAvailableAt = new Date(
        scheduledAt.getTime() +
          Math.ceil((input.recipientCount * 1_000) / recipientsPerSecond),
      );

      const unchanged = sql`exists (select 1 from ${awsSesRateLimitStates} where ${and(
        eq(awsSesRateLimitStates.scopeHash, input.scopeHash),
        eq(awsSesRateLimitStates.nextAvailableAt, state.nextAvailableAt),
      )})`;
      const [, advanced] = await db.batch([
        // Reserve first, while the state still holds the value we read.
        db.run(sql`
          insert into ${awsSesSendReservations}
            (id, scope_hash, reservation_key, recipient_count, scheduled_at, created_at)
          select ${crypto.randomUUID()}, ${input.scopeHash}, ${input.reservationKey},
                 ${input.recipientCount}, ${scheduledAt.getTime()}, ${databaseNow.getTime()}
          where ${unchanged}
          on conflict do nothing
        `),
        db
          .update(awsSesRateLimitStates)
          .set({ nextAvailableAt, updatedAt: databaseNow })
          .where(
            and(
              eq(awsSesRateLimitStates.scopeHash, input.scopeHash),
              eq(awsSesRateLimitStates.nextAvailableAt, state.nextAvailableAt),
            ),
          )
          .returning({ scopeHash: awsSesRateLimitStates.scopeHash }),
      ]);
      if (advanced.length === 1) {
        return { delayMs, scheduledAt };
      }
      // Lost the race (or a concurrent caller reserved the same key): retry,
      // which replays an existing reservation or recomputes the slot.
    }
    throw new Error("Amazon SES quota state is contended; retry the send.");
  },
};

async function findReservation(scopeHash: string, reservationKey: string) {
  const [existing] = await db
    .select({ scheduledAt: awsSesSendReservations.scheduledAt })
    .from(awsSesSendReservations)
    .where(
      and(
        eq(awsSesSendReservations.scopeHash, scopeHash),
        eq(awsSesSendReservations.reservationKey, reservationKey),
      ),
    )
    .limit(1);
  return existing;
}
