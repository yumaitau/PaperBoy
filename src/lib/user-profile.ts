import { APIError } from "better-auth/api";

const MAX_NAME_LENGTH = 120;
const MAX_EMAIL_LENGTH = 320;
const MAX_IMAGE_LENGTH = 2048;

/** Line breaks, and characters that change the direction of the text around them. */
const DISRUPTIVE = /[\u0000-\u001f\u007f-\u009f\u2028-\u202e\u2066-\u2069]+/g;

function refuse(message: string): never {
  throw new APIError("BAD_REQUEST", { code: "INVALID_PROFILE", message });
}

/**
 * What somebody may call themselves. The forms have the same limits, but anyone
 * can post to the sign-in API, and others in the organisation are shown the name.
 */
export function checkedProfile<
  T extends { email?: unknown; image?: unknown; name?: unknown },
>(profile: T): T {
  if (typeof profile.email === "string" && profile.email.length > MAX_EMAIL_LENGTH) {
    refuse("Email addresses have at most 320 characters.");
  }
  if (
    typeof profile.image === "string" &&
    (profile.image.length > MAX_IMAGE_LENGTH || !/^(?:https:\/\/|\/(?!\/))/.test(profile.image))
  ) {
    refuse("Pictures need an https address of at most 2,048 characters.");
  }
  if (typeof profile.name !== "string") return profile;
  const name = profile.name.toWellFormed().replace(DISRUPTIVE, " ").trim();
  if (!name || name.length > MAX_NAME_LENGTH) refuse("Names have 1 to 120 characters.");
  return { ...profile, name };
}
