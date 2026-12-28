import { and, eq, gt } from "drizzle-orm";
import { db } from "@/db";
import { jobHeartbeats } from "@/db/schema";

/**
 * Jobs liveness signal. The per-minute cron writes a heartbeat row; the dashboard
 * reports the worker live while the row is younger than the TTL. (Previously a
 * Redis SETEX key written by the BullMQ worker.)
 */
export const JOB_HEARTBEAT_TTL_SECONDS = 150;

export type JobHeartbeatStore = {
  get: (key: string) => Promise<string | null>;
  set: (key: string, value: string, ttlSeconds: number) => Promise<void>;
};

export function jobHeartbeatKey(prefix: string): string {
  return `${prefix}:jobs:heartbeat`;
}

export function memoryJobHeartbeatStore(): JobHeartbeatStore {
  const values = new Map<string, { expiresAt: number; value: string }>();
  return {
    async get(key) {
      const entry = values.get(key);
      if (!entry) return null;
      if (entry.expiresAt <= Date.now()) {
        values.delete(key);
        return null;
      }
      return entry.value;
    },
    async set(key, value, ttlSeconds) {
      values.set(key, {
        expiresAt: Date.now() + ttlSeconds * 1_000,
        value,
      });
    },
  };
}

/** D1-backed store using the `job_heartbeats` table. */
export const d1JobHeartbeatStore: JobHeartbeatStore = {
  async get(key) {
    const [row] = await db
      .select({ value: jobHeartbeats.value })
      .from(jobHeartbeats)
      .where(
        and(
          eq(jobHeartbeats.key, key),
          gt(jobHeartbeats.expiresAt, Date.now()),
        ),
      )
      .limit(1);
    return row?.value ?? null;
  },
  async set(key, value, ttlSeconds) {
    const expiresAt = Date.now() + ttlSeconds * 1_000;
    await db
      .insert(jobHeartbeats)
      .values({ expiresAt, key, value })
      .onConflictDoUpdate({
        set: { expiresAt, value },
        target: jobHeartbeats.key,
      });
  },
};

export async function touchJobHeartbeat(input: {
  prefix?: string;
  store?: JobHeartbeatStore;
  workerId: string;
}): Promise<void> {
  const store = input.store ?? d1JobHeartbeatStore;
  await store.set(
    jobHeartbeatKey(input.prefix ?? "paperboy"),
    input.workerId.slice(0, 96),
    JOB_HEARTBEAT_TTL_SECONDS,
  );
}

export async function jobsWorkerIsLive(input: {
  prefix?: string;
  store?: JobHeartbeatStore;
} = {}): Promise<boolean> {
  const store = input.store ?? d1JobHeartbeatStore;
  try {
    return Boolean(await store.get(jobHeartbeatKey(input.prefix ?? "paperboy")));
  } catch {
    return false;
  }
}
