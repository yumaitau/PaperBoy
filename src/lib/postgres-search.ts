import { domainToASCII } from "node:url";
import { or, sql, type SQL, type SQLWrapper } from "drizzle-orm";
import { asciiLower } from "@/lib/ascii";

/** Enough for any one alphabet. D1 refuses an expression over 100 levels deep. */
const MAX_FOLDED_LETTERS = 60;

/** Letters beyond A-Z in `term` that have a capital of their own, as [capital, small]. */
function casedLetters(term: string): [string, string][] {
  const pairs = new Map<string, string>();
  for (const [letter] of term.matchAll(/[^\u0000-\u007f]/gu)) {
    const [capital, small] = [letter.toUpperCase(), letter.toLowerCase()];
    // "ß" becomes two letters and "ŉ" three; those only match as they are.
    if (capital !== small && /^\p{L}$/u.test(capital) && /^\p{L}$/u.test(small)) pairs.set(capital, small);
  }
  return [...pairs].slice(0, MAX_FOLDED_LETTERS);
}

/**
 * How an address on the international domain at the end of `term` is kept: mail for
 * müller.de goes to xn--mller-kva.de. Null if there is no such domain.
 */
function asciiDomain(term: string): string | null {
  const at = term.lastIndexOf("@") + 1;
  const domain = term.slice(at);
  if (!/[^\u0000-\u007f]/.test(domain) || !/^[\p{L}\p{M}\p{N}.-]+$/u.test(domain)) return null;
  const ascii = domainToASCII(domain);
  return ascii && asciiLower(term.slice(0, at)) + ascii;
}

/**
 * Case-insensitive "contains" for D1.
 *
 * Uses `instr` because D1 rejects LIKE patterns over 50 bytes, which is shorter
 * than many email addresses. It also needs no wildcard escaping. SQLite's
 * `lower()` folds A-Z only, so the other letters of the term are folded here.
 */
export function containsInsensitive(column: SQLWrapper | SQL, term: string): SQL {
  const letters = casedLetters(term);
  const small = new Map(letters);
  // Letters cannot end a string, so they need no parameters, of which D1 allows 100.
  const folded = letters.reduce<SQL>(
    (value, [capital, letter]) => sql`replace(${value}, ${sql.raw(`'${capital}'`)}, ${sql.raw(`'${letter}'`)})`,
    sql`lower(${column})`,
  );
  const wanted = asciiLower(term).replace(/[^\u0000-\u007f]/gu, (letter) => small.get(letter) ?? letter);
  // Most text has as many bytes as characters, so it has none of these letters to fold.
  const matches = [
    letters.length > 0
      ? sql`(length(cast(${column} as blob)) > length(${column}) and instr(${folded}, ${wanted}) > 0)`
      : sql`instr(${folded}, ${wanted}) > 0`,
  ];

  const domain = asciiDomain(term);
  if (domain) {
    // xn--mller-kvab is another word altogether, so such a label counts only as a whole.
    const whole = /(?:^|[.@])xn--[^.@]*$/.test(domain);
    for (const end of whole ? [".", ">", '"'] : [""]) {
      matches.push(sql`instr(lower(${column}) || '.', ${domain + end}) > 0`);
    }
  }
  return or(...matches)!;
}
