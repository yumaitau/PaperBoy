import { sql, type SQL, type SQLWrapper } from "drizzle-orm";

/**
 * Builds a case-insensitive "contains" pattern, escaping the LIKE
 * metacharacters so an operator searching for `a_b` or `%` matches those
 * characters literally instead of every row.
 *
 * Pair the pattern with `escape '\\'`, or use `containsInsensitive` below.
 */
export function containsPattern(term: string): string {
  return `%${term.replace(/[\\%_]/g, "\\$&")}%`;
}

/**
 * SQLite/D1 replacement for PostgreSQL `column ilike '%term%' escape '\\'`.
 * Both sides are lower()-ed so non-ASCII letters that SQLite's LIKE treats
 * case-sensitively still match the ASCII-folded term consistently.
 */
export function containsInsensitive(column: SQLWrapper | SQL, term: string): SQL {
  return sql`lower(${column}) like ${containsPattern(term.toLowerCase())} escape '\\'`;
}
