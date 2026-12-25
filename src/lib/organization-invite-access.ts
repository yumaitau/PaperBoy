export const ORGANIZATION_INVITATION_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function isOrganizationInvitationId(
  value: unknown,
): value is string {
  return (
    typeof value === "string" && ORGANIZATION_INVITATION_ID_PATTERN.test(value)
  );
}

export function organizationInvitePath(invitationToken: string): string {
  if (!isOrganizationInvitationId(invitationToken)) {
    throw new Error("INVALID_INVITATION_ID");
  }

  return `/invite/${invitationToken}`;
}

const MAX_AUTH_CALLBACK_PATH_LENGTH = 2048;

export function safeAuthCallbackPath(value: unknown): string {
  if (
    typeof value !== "string" ||
    value.length > MAX_AUTH_CALLBACK_PATH_LENGTH ||
    !value.startsWith("/") ||
    value.startsWith("//") ||
    /[\u0000-\u001f\u007f\\]/.test(value)
  ) {
    return "/app";
  }

  let parsed: URL;
  try {
    parsed = new URL(value, "https://paperboy.invalid");
  } catch {
    return "/app";
  }

  if (parsed.origin !== "https://paperboy.invalid") {
    return "/app";
  }

  const path = parsed.pathname;
  if (
    path !== "/app" &&
    !path.startsWith("/app/") &&
    !path.startsWith("/invite/")
  ) {
    return "/app";
  }

  return `${path}${parsed.search}${parsed.hash}`;
}
