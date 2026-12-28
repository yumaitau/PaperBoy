import { and, asc, eq, gt, lt } from "drizzle-orm";
import { db } from "@/db";
import { jobHeartbeats, messages } from "@/db/schema";
import { stuckBroadcastQuery } from "@/lib/broadcast-trouble";
import { heldByDailyLimit } from "@/lib/daily-limit";
import { databaseBytes, databaseNearlyFull, NO_ROOM_FROM_PERCENT } from "@/lib/database-size";
import { jobHeartbeatKey } from "@/lib/job-heartbeat";
import { mailPutOffQuery } from "@/lib/mail-put-off";
import { migrationsPending } from "@/lib/pending-migrations";
import { stuckAtProviderQuery } from "@/lib/provider-trouble";

/** Far beyond what a busy queue takes, so that a large broadcast is no alarm. */
const OVERDUE_MS = 30 * 60_000;

/**
 * What keeps mail from going out: `database` does not answer, `jobs` is the
 * per-minute cron that has stopped, and `overdue_email` is mail that should have
 * left half an hour ago, as when the queue stands still while the cron goes on.
 * With `daily_limit` the provider takes no more today, also no sign-in codes, and with
 * `provider` it cannot be reached or refuses the account. `broadcast` is one that
 * should be going out and is not. With `migrations` the code is newer than the database,
 * and with `received_mail` mail from outside is put off, for whatever reason.
 * `database_full` comes a little before every write fails.
 */
export type HealthProblem = "broadcast" | "daily_limit" | "database" | "database_full" | "jobs" | "migrations" | "overdue_email" | "provider" | "received_mail";

export async function healthProblems(now = Date.now()): Promise<HealthProblem[]> {
  try {
    const [[[heartbeat], [overdue], [held], [stuck], [broadcast], [putOff]], behind, bytes] = await Promise.all([
      db.batch([
        db
          .select({ key: jobHeartbeats.key })
          .from(jobHeartbeats)
          .where(and(eq(jobHeartbeats.key, jobHeartbeatKey("paperboy")), gt(jobHeartbeats.expiresAt, now)))
          .limit(1),
        db
          .select({ id: messages.id })
          .from(messages)
          .where(and(eq(messages.status, "queued"), lt(messages.nextAttemptAt, new Date(now - OVERDUE_MS))))
          .orderBy(asc(messages.nextAttemptAt))
          .limit(1),
        db.select({ id: messages.id }).from(messages).where(heldByDailyLimit(now)).limit(1),
        stuckAtProviderQuery(now),
        stuckBroadcastQuery(now, OVERDUE_MS),
        mailPutOffQuery(now),
      ]),
      migrationsPending(),
      databaseBytes(),
    ]);
    return [
      ...(heartbeat ? [] : ["jobs" as const]),
      ...(overdue ? ["overdue_email" as const] : []),
      ...(held ? ["daily_limit" as const] : []),
      ...(stuck ? ["provider" as const] : []),
      ...(broadcast ? ["broadcast" as const] : []),
      ...(behind ? ["migrations" as const] : []),
      ...(putOff ? ["received_mail" as const] : []),
      ...((databaseNearlyFull(bytes) ?? 0) >= NO_ROOM_FROM_PERCENT ? ["database_full" as const] : []),
    ];
  } catch {
    return ["database"];
  }
}
