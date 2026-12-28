import "./d1-test-env";
import { mock } from "bun:test";

/**
 * Runs console server actions as the console does: the real session code reads
 * the cookie of whoever is signed in, and a redirect is part of the answer.
 */
Object.assign(process.env, {
  BETTER_AUTH_SECRET: process.env.BETTER_AUTH_SECRET ?? "x".repeat(40),
  BETTER_AUTH_URL: process.env.BETTER_AUTH_URL ?? "https://paperboy.test",
});

/** Let anybody sign up. Not only once, as other test files in the process close it. */
export function openSignUp(): void {
  process.env.PAPERBOY_PUBLIC_SIGNUP_ENABLED = "true";
}
openSignUp();

let cookie = "";
mock.module("next/cache", () => ({ revalidatePath() {} }));
mock.module("next/headers", () => ({
  cookies: async () => ({ set() {} }),
  headers: async () => new Headers(cookie ? { cookie } : {}),
}));

// Loaded with the file, as opening this many modules can outlast a test's limit.
const { auth } = await import("../../src/lib/auth");
const { getSession } = await import("../../src/lib/session");

export type ConsoleUser = { cookie: string; email: string; id: string; orgId: string };

/** Act as this person from now on, or as nobody. */
export function signInAs(user: ConsoleUser | null): void {
  cookie = user?.cookie ?? "";
}

/** Create an account the way the sign-up page does, with its own organisation. */
export async function signUp(name: string): Promise<ConsoleUser> {
  openSignUp();
  const email = `${name.toLowerCase()}-${crypto.randomUUID()}@example.com`;
  const response = await auth.api.signUpEmail({
    asResponse: true,
    body: { email, name, password: "correct horse battery staple" },
  });
  const session = /(?:__Secure-)?better-auth\.session_token=[^;]+/.exec(
    response.headers.get("set-cookie") ?? "",
  );
  if (!session) throw new Error(`Sign-up answered ${response.status} without a session.`);
  signInAs({ cookie: session[0], email, id: "", orgId: "" });
  const signedIn = await getSession();
  signInAs(null);
  return {
    cookie: session[0],
    email,
    id: signedIn!.user.id,
    orgId: signedIn!.user.activeOrgId!,
  };
}

/** Where an action sent the browser, or what it returned to the page. */
export async function answer(action: () => Promise<unknown>): Promise<string> {
  try {
    return JSON.stringify(await action()) ?? "nothing";
  } catch (error) {
    const digest = (error as { digest?: unknown }).digest;
    if (typeof digest !== "string" || !digest.startsWith("NEXT_REDIRECT;")) throw error;
    return digest.split(";").slice(2, -2).join(";");
  }
}

export function form(fields: Record<string, string | File>): FormData {
  const data = new FormData();
  for (const [name, value] of Object.entries(fields)) data.set(name, value);
  return data;
}
