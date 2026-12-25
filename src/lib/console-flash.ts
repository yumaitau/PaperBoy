const MAX_CONSOLE_ERROR_LENGTH = 300;

/**
 * Bound and sanitize query-string error messages rendered by console pages.
 * Strips ASCII control characters and truncates without splitting UTF-16 surrogate pairs.
 */
export function safeConsoleErrorMessage(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const cleaned = value.replace(/[\u0000-\u001f\u007f]+/g, " ").trim();
  if (!cleaned) return null;
  if (cleaned.length <= MAX_CONSOLE_ERROR_LENGTH) return cleaned;
  let bounded = cleaned.slice(0, MAX_CONSOLE_ERROR_LENGTH);
  if (/[\ud800-\udbff]$/.test(bounded)) {
    bounded = bounded.slice(0, -1);
  }
  return bounded ? `${bounded}…` : null;
}
