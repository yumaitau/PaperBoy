/**
 * Who may create an account without an invitation: nobody, everybody, or only the
 * first person, so that an installation can be begun without opening it to all.
 */
export type SignUpPolicy = "closed" | "first" | "open";

export function signUpPolicy(
  environment: Readonly<Record<string, string | undefined>> = process.env,
): SignUpPolicy {
  const value = environment.PAPERBOY_PUBLIC_SIGNUP_ENABLED;

  if (value === undefined || value === "" || value === "false") return "closed";
  if (value === "true") return "open";
  if (value === "first") return "first";

  throw new Error(
    "PAPERBOY_PUBLIC_SIGNUP_ENABLED must be true, false, or first.",
  );
}
