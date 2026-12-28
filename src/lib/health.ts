import { and, asc, eq, gt, lt } from "drizzle-orm";
import { db } from "@/db";
import { jobHeartbeats, messages } from "@/db/schema";
import { jobHeartbeatKey } from "@/lib/job-heartbeat";

/** Far beyond what a busy queue takes, so that a large broadcast is no alarm. */
const OVERDUE_MS = 30 * 60_000;

/**
 * What keeps mail from going out: `database` does not answer, `jobs` is the
 * per-minute cron that has stopped, and `overdue_email` is mail that should have
 * left half an hour ago, as when the queue stands still while the cron goes on.
 */
export type HealthProblem = "database" | "jobs" | "overdue_email";

export async function healthProblems(now = Date.now()): Promise<HealthProblem[]> {
  try {
    const [[heartbeat], [overdue]] = await db.batch([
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
    ]);
    return [...(heartbeat ? [] : ["jobs" as const]), ...(overdue ? ["overdue_email" as const] : [])];
  } catch {
    return ["database"];
  }
}
