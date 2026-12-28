import { domainToASCII } from "node:url";
import { or, sql, type SQL, type SQLWrapper } from "drizzle-orm";
import { asciiLower } from "@/lib/ascii";

/**
 * The ways in which what somebody types may be written in the database. SQLite's
 * `lower()` folds A-Z only, and an address on müller.de is kept, as it is sent,
 * on xn--mller-kva.de.
 */
function spellings(term: string): string[] {
  if (/^[\u0000-\u007f]*$/.test(term)) return [asciiLower(term)];
  const lower = term.toLowerCase();
  const at = term.lastIndexOf("@") + 1;
  const domain = domainToASCII(term.slice(at));
  return [
    ...new Set(
      [
        term,
        lower,
        term.toUpperCase(),
        lower.replace(/(?<!\p{L}\p{M}*)\p{L}/gu, (letter) => letter.toUpperCase()),
        ...(domain ? [term.slice(0, at) + domain] : []),
      ].map(asciiLower),
    ),
  ];
}

/**
 * Case-insensitive "contains" for D1.
 *
 * Uses `instr` because D1 rejects LIKE patterns over 50 bytes, which is shorter
 * than many email addresses. It also needs no wildcard escaping.
 */
export function containsInsensitive(column: SQLWrapper | SQL, term: string): SQL {
  return or(...spellings(term).map((spelling) => sql`instr(lower(${column}), ${spelling}) > 0`))!;
}
