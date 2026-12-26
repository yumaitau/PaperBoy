import { sql, type SQL, type SQLWrapper } from "drizzle-orm";
import { asciiLower } from "@/lib/ascii";

/**
 * Case-insensitive "contains" for D1.
 *
 * Uses `instr` because D1 rejects LIKE patterns over 50 bytes, which is shorter
 * than many email addresses. It also needs no wildcard escaping. SQLite's
 * `lower()` folds ASCII only, so the term is folded the same way; a full
 * Unicode fold would stop "Élan" from matching itself.
 */
export function containsInsensitive(column: SQLWrapper | SQL, term: string): SQL {
  return sql`instr(lower(${column}), ${asciiLower(term)}) > 0`;
}
