const MAX_CONSOLE_ERROR_LENGTH = 300;

/**
 * Return the first string value for a Next.js searchParams entry, ignoring
 * repeated array parameters and absent values.
 */
export function firstSearchParam(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

/**
 * Look up a console flash message using own-property semantics so query values
 * like "toString", "constructor", or "__proto__" never resolve to prototype methods.
 */
export function lookupFlashMessage(
  messages: Readonly<Record<string, string>>,
  key: unknown,
): string | null {
  if (typeof key !== "string" || !Object.hasOwn(messages, key)) return null;
  return messages[key];
}

/**
 * Parse an unsigned decimal query-string integer within JS safe-integer range.
 */
export function safeNonNegativeIntParam(value: unknown): number | null {
  if (typeof value !== "string" || !/^\d+$/.test(value)) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

/**
 * Bound and sanitize query-string error messages rendered by console pages.
 * Strips ASCII control characters and truncates without splitting UTF-16 surrogate pairs.
 */
export function safeConsoleErrorMessage(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const cleaned = value
    .toWellFormed()
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .trim();
  if (!cleaned) return null;
  if (cleaned.length <= MAX_CONSOLE_ERROR_LENGTH) return cleaned;
  let bounded = cleaned.slice(0, MAX_CONSOLE_ERROR_LENGTH);
  if (/[\ud800-\udbff]$/.test(bounded)) {
    bounded = bounded.slice(0, -1);
  }
  bounded = bounded.trimEnd();
  return bounded ? `${bounded}…` : null;
}

/**
 * Bound and sanitize query-string search inputs rendered or forwarded by console
 * pages. Strips ASCII control characters and truncates without splitting UTF-16
 * surrogate pairs.
 */
export function safeConsoleSearchQuery(
  value: unknown,
  maxLength = 254,
): string {
  if (typeof value !== "string") return "";
  const cleaned = value
    .toWellFormed()
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .trim();
  if (!cleaned || maxLength < 1) return "";
  if (cleaned.length <= maxLength) return cleaned;
  let bounded = cleaned.slice(0, maxLength);
  if (/[\ud800-\udbff]$/.test(bounded)) {
    bounded = bounded.slice(0, -1);
  }
  return bounded.trimEnd();
}

/** The first thing wrong with some input, and in which row if it was a CSV file. */
export function firstIssue(
  issues: readonly { field: string; message: string }[],
  otherwise: string,
): string {
  const [issue] = issues;
  if (!issue) return otherwise;
  const row = /^csv\.(?:rows\.)?(\d+)/.exec(issue.field)?.[1];
  return row ? `Row ${row}: ${issue.message}` : issue.message;
}
