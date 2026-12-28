import { and, asc, eq, gt, inArray, lt, ne, notExists, or, sql } from "drizzle-orm";
import { db } from "@/db";
import { broadcastRecipients, broadcasts } from "@/db/schema";
import { BROADCAST_HOLD_REASONS } from "@/lib/broadcast-core";

const DAY_MS = 24 * 60 * 60_000;

/**
 * A live broadcast that should be going out and is not: nobody started it, it stands
 * still halfway, or PaperBoy itself holds it back. One that somebody paused, or that
 * waits for the send limit, is none. A broadcast that PaperBoy has paused counts for a
 * day only, as it stays paused until somebody acts and would hide the next problem.
 */
export function stuckBroadcastQuery(now: number, overdueMs: number) {
  const overdue = new Date(now - overdueMs);
  const heldBecause = db
    .select({ failureCode: broadcastRecipients.failureCode })
    .from(broadcastRecipients)
    .where(and(eq(broadcastRecipients.broadcastId, broadcasts.id), eq(broadcastRecipients.status, "pending")))
    .orderBy(asc(broadcastRecipients.position))
    .limit(1);
  const held = inArray(sql`${heldBecause}`, [...BROADCAST_HOLD_REASONS]);
  const reachedSomebody = db
    .select({ one: sql`1` })
    .from(broadcastRecipients)
    .where(and(eq(broadcastRecipients.broadcastId, broadcasts.id), gt(broadcastRecipients.processedAt, overdue)));
  return db
    .select({ id: broadcasts.id })
    .from(broadcasts)
    .where(
      and(
        eq(broadcasts.environment, "live"),
        or(
          and(eq(broadcasts.status, "scheduled"), or(
              lt(broadcasts.scheduledFor, overdue),
              // PaperBoy tries again every few minutes. Further ahead is where somebody moved it.
              and(lt(broadcasts.scheduledFor, new Date(now + overdueMs)), held),
            ),
          ),
          and(eq(broadcasts.status, "running"), lt(broadcasts.updatedAt, overdue), notExists(reachedSomebody)),
          and(eq(broadcasts.status, "paused"), gt(broadcasts.pausedAt, new Date(now - DAY_MS)),
            held,
            // PaperBoy never pauses one for this, so somebody has.
            ne(sql`${heldBecause}`, "sending_unavailable"),
          ),
        ),
      ),
    )
    .limit(1);
}
