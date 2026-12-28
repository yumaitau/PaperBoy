import { sql } from "drizzle-orm";
import { db } from "@/db";

/** The most one D1 database can hold. Every write fails once it is reached. */
const D1_MAX_BYTES = 10 * 10 ** 9;
const WARN_FROM = 0.8;
/** From here on the last room is kept for mail that people send. */
export const NO_ROOM_FROM_PERCENT = 95;

/** The database's size in bytes, which D1 reports with every answer, or null. */
export async function databaseBytes(): Promise<number | null> {
  const { meta } = (await db.run(sql`select 1`)) as { meta?: { size_after?: number } };
  return meta?.size_after ?? null;
}

/** How full the database is, as a whole percentage, once that is a concern. */
export function databaseNearlyFull(bytes: number | null): number | null {
  if (bytes === null || bytes < D1_MAX_BYTES * WARN_FROM) return null;
  return Math.min(100, Math.floor((bytes / D1_MAX_BYTES) * 100));
}
