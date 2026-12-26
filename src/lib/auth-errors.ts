/**
 * The message for a failed sign-in or security change. A throttled request says
 * nothing about the credentials, so it must not read as a wrong password.
 */
export function authErrorMessage(
  error: { status?: number },
  message: string,
): string {
  return error.status === 429
    ? "Too many attempts. Wait a few seconds, then try again."
    : message;
}
