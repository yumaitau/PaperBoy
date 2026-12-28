/**
 * Database error classification. The app was written against PostgreSQL SQLSTATE
 * codes; on D1/SQLite the same conditions surface as message text. Only the
 * codes PaperBoy relies on are mapped.
 */
const SQLITE_EQUIVALENTS: Record<string, RegExp> = {
  // unique_violation
  "23505": /UNIQUE constraint failed|SQLITE_CONSTRAINT_UNIQUE|SQLITE_CONSTRAINT_PRIMARYKEY/i,
  // foreign_key_violation
  "23503": /FOREIGN KEY constraint failed|SQLITE_CONSTRAINT_FOREIGNKEY/i,
  // check_violation
  "23514": /CHECK constraint failed|SQLITE_CONSTRAINT_CHECK/i,
};

export function isPostgresErrorCode(
  error: unknown,
  expectedCode: string,
  seen = new Set<object>(),
): boolean {
  if (!error || typeof error !== "object" || seen.has(error)) {
    return false;
  }
  seen.add(error);

  if (
    ("code" in error && error.code === expectedCode) ||
    ("errno" in error && error.errno === expectedCode)
  ) {
    return true;
  }

  const pattern = Object.hasOwn(SQLITE_EQUIVALENTS, expectedCode)
    ? SQLITE_EQUIVALENTS[expectedCode]
    : undefined;
  if (
    pattern &&
    "message" in error &&
    typeof error.message === "string" &&
    pattern.test(error.message)
  ) {
    return true;
  }

  return (
    "cause" in error &&
    isPostgresErrorCode(error.cause, expectedCode, seen)
  );
}
