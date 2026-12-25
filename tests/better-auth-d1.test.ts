import "./support/d1-test-env";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { installTestDatabase, type LocalDatabase } from "../src/db/local";
import { accounts, orgMembers, sessions, users } from "../src/db/schema";

const env = {
  BETTER_AUTH_SECRET: "x".repeat(40),
  BETTER_AUTH_URL: "https://paperboy.test",
  PAPERBOY_PUBLIC_SIGNUP_ENABLED: "true",
};
const prior = Object.fromEntries(Object.keys(env).map((name) => [name, process.env[name]]));
let local: LocalDatabase;

beforeAll(() => {
  Object.assign(process.env, env);
  local = installTestDatabase();
});
afterAll(() => {
  local.close();
  for (const [name, value] of Object.entries(prior)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

test("Better Auth signs up, provisions a workspace and signs in on D1 without transactions", async () => {
  // auth.ts reads its env and builds the adapter around the lazy `db` proxy at import.
  const { auth } = await import("../src/lib/auth");
  const email = `${crypto.randomUUID()}@example.com`;

  const signUp = await auth.api.signUpEmail({
    body: { email, name: "D1 Tester", password: "correct horse battery staple" },
  });
  expect(signUp.user.email).toBe(email);

  const [user] = await local.db.select().from(users).where(eq(users.email, email));
  expect(user.createdAt).toBeInstanceOf(Date);
  expect(user.timezone).toBe("Australia/Sydney");
  // The after-create hook provisioned the default workspace through a D1 batch.
  expect(user.defaultOrgId).toBeTruthy();
  expect(user.activeOrgId).toBe(user.defaultOrgId);
  const [membership] = await local.db.select().from(orgMembers).where(eq(orgMembers.userId, user.id));
  expect(membership.role).toBe("owner");
  expect(membership.orgId).toBe(user.defaultOrgId!);
  expect(await local.db.select().from(accounts).where(eq(accounts.userId, user.id))).toHaveLength(1);

  const signIn = await auth.api.signInEmail({
    body: { email, password: "correct horse battery staple" },
  });
  expect(signIn.user.id).toBe(user.id);
  const [session] = await local.db.select().from(sessions).where(eq(sessions.userId, user.id));
  expect(session.expiresAt.getTime()).toBeGreaterThan(Date.now());

  // Session lookup by cookie runs the adapter's findOne/update paths on D1.
  const cookieName = "better-auth.session_token";
  const signed = await auth.api.signInEmail({
    asResponse: true,
    body: { email, password: "correct horse battery staple" },
  });
  const setCookie = signed.headers.get("set-cookie") ?? "";
  const cookie = new RegExp(`(?:__Secure-)?${cookieName.replace(".", "\\.")}=[^;]+`).exec(setCookie)?.[0];
  expect(cookie).toBeTruthy();
  const resolved = await auth.api.getSession({ headers: new Headers({ cookie: cookie! }) });
  expect(resolved?.user.id).toBe(user.id);

  await expect(
    auth.api.signInEmail({ body: { email, password: "wrong password!!" } }),
  ).rejects.toThrow();
}, 30_000);
