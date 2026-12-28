import { sql, type SQL, type SQLWrapper } from "drizzle-orm";

/** Names in the order people expect. SQLite by itself puts "Zoe" before "adam". */
export function byName(column: SQLWrapper): SQL {
  return sql`lower(${column})`;
}
