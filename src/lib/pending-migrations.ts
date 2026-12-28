import { sql } from "drizzle-orm";
import { db } from "@/db";
import journal from "../../migrations/meta/_journal.json";

const NEWEST = `${journal.entries[journal.entries.length - 1].tag}.sql`;

/**
 * Whether this version was deployed without the migrations that came with it.
 * Sending can go on as if nothing were wrong while all received mail is put off.
 * A database that keeps no list of its migrations, as in tests, cannot tell.
 */
export async function migrationsPending(newest = NEWEST): Promise<boolean> {
  try {
    const rows = await db.all(sql`select 1 from d1_migrations where name = ${newest} limit 1`);
    return rows.length === 0;
  } catch (error) {
    if (/no such table/i.test(`${error} ${error instanceof Error ? error.cause : ""}`)) return false;
    throw error;
  }
}
