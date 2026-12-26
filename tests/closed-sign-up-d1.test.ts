import "./support/d1-test-env";
import { afterAll, beforeAll, expect, test } from "bun:test";
import type { LocalDatabase } from "../src/db/local";
import { users } from "../src/db/schema";
import { inviteOrganizationMember } from "../src/lib/organizations";
import { installD1TestDatabase } from "./d1-test-helpers";
import { seedMember, seedOrg } from "./helpers/d1-seed";

const environment = {
  BETTER_AUTH_SECRET: process.env.BETTER_AUTH_SECRET ?? "x".repeat(40),
  BETTER_AUTH_URL: process.env.BETTER_AUTH_URL ?? "https://paperboy.test",
  PAPERBOY_PUBLIC_SIGNUP_ENABLED: "false",
};
const original = Object.keys(environment).map((name) => [name, process.env[name]] as const);
Object.assign(process.env, environment);
const { POST } = await import("../src/app/api/auth/[...all]/route");

let local: LocalDatabase;
beforeAll(() => {
  Object.assign(process.env, environment);
  local = installD1TestDatabase();
});
afterAll(() => {
  local.close();
  for (const [name, value] of original) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

let client = 0;
async function signUp(email: string, callbackURL?: string) {
  const origin = new URL(environment.BETTER_AUTH_URL).origin;
  const response = await POST(
    new Request(`${origin}/api/auth/sign-up/email`, {
      body: JSON.stringify({ callbackURL, email, name: "Somebody", password: "correct horse battery" }),
      headers: {
        "cf-connecting-ip": `203.0.113.${(client += 1)}`,
        "content-type": "application/json",
        origin,
      },
      method: "POST",
    }),
  );
  return { body: await response.text(), status: response.status };
}

test("with sign-up closed, a stranger cannot learn who has an account", async () => {
  await local.db.insert(users).values({ email: "known@example.com", id: "known", name: "Known" });
  const unknown = await signUp("nobody@example.com");
  expect(unknown.status).toBe(400);
  expect(await signUp("known@example.com")).toEqual(unknown);
  expect(await signUp("KNOWN@example.com")).toEqual(unknown);
  expect(await signUp("known@example.com", `/invite/${crypto.randomUUID()}`)).toEqual(unknown);
});

test("with an invitation, an account can still be made", async () => {
  const orgId = await seedOrg(local.db);
  const { invitationToken } = await inviteOrganizationMember({
    actorUserId: await seedMember(local.db, [orgId], undefined, "owner"),
    email: "guest@example.com",
    orgId,
    role: "member",
  });
  expect((await signUp("other@example.com", `/invite/${invitationToken}`)).status).toBe(400);
  expect((await signUp("guest@example.com", `/invite/${invitationToken}`)).status).toBe(200);
});
