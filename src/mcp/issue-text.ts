const MAX_ISSUES_SHOWN = 10;

/**
 * Validation issues as tool result text. Every line names its field, so that an
 * agent can correct the call instead of guessing: "csv.rows.3.email: Must be one
 * plain email address."
 */
export function issueText(
  issues: readonly { field: string; message: string }[] | undefined,
  fallback: string,
): string {
  if (!issues?.length) return fallback;
  const lines = issues
    .slice(0, MAX_ISSUES_SHOWN)
    .map(({ field, message }) => `${field}: ${message}`);
  const hidden = issues.length - lines.length;
  if (hidden > 0) lines.push(`${hidden} more not shown.`);
  return lines.join("\n");
}
