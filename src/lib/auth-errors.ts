/**
 * The message for a failed sign-in or security change. A throttled request says
 * nothing about the credentials, so it must not read as a wrong password. A
 * locked account also answers 429, but waiting a few seconds does not help.
 */
export function authErrorMessage(
  error: { code?: string; status?: number },
  message: string,
): string {
  if (error.code === "ACCOUNT_TEMPORARILY_LOCKED") {
    return "Too many wrong codes. This account is locked for 15 minutes.";
  }
  if (error.code === "SESSION_NOT_FRESH") {
    return "This needs a sign-in from the last 24 hours. Sign out and in again, then try once more.";
  }
  return error.status === 429
    ? "Too many attempts. Wait a few seconds, then try again."
    : message;
}

/** Whether a sign-in that waited for its second factor can no longer be finished. */
export function challengeRanOut(error: { code?: string }): boolean {
  return (
    error.code === "INVALID_TWO_FACTOR_COOKIE" ||
    error.code === "TOO_MANY_ATTEMPTS_REQUEST_NEW_CODE"
  );
}
