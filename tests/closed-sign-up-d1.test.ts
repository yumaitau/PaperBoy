import "./support/d1-test-env";
import { afterAll, beforeAll, expect, test } from "bun:test";
import type { LocalDatabase } from "../src/db/local";
import { createDatabase, setDatabase } from "../src/db";
import { orgMembers, orgs, users } from "../src/db/schema";
import { inviteOrganizationMember, signUpIsOpen } from "../src/lib/organizations";
import { installD1TestDatabase } from "./d1-test-helpers";
import { seedMember, seedOrg } from "./helpers/d1-seed";
import { runOverlapping, watchedBinding } from "./support/overlap";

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

test("a new installation lets in the first person, and nobody after that", async () => {
  local.close();
  local = installD1TestDatabase();
  process.env.PAPERBOY_PUBLIC_SIGNUP_ENABLED = "first";
  try {
    expect(await signUpIsOpen()).toBe(true);
    expect((await signUp("owner@example.com")).status).toBe(200);
    expect(await signUpIsOpen()).toBe(false);
    const late = await signUp("late@example.com");
    expect(late.status).toBe(400);
    // Nor does it say who was first.
    expect(await signUp("owner@example.com")).toEqual(late);
    const [owner] = await local.db.select().from(orgMembers);
    expect(owner.role).toBe("owner");

    // Whom the owner invites can still join.
    const { invitationToken } = await inviteOrganizationMember({
      actorUserId: owner.userId, email: "guest@example.com", orgId: owner.orgId, role: "member",
    });
    expect((await signUp("guest@example.com", `/invite/${invitationToken}`)).status).toBe(200);
  } finally {
    process.env.PAPERBOY_PUBLIC_SIGNUP_ENABLED = "false";
  }
});

test("of two people who sign up as the first at the same moment, one gets in", async () => {
  process.env.PAPERBOY_PUBLIC_SIGNUP_ENABLED = "first";
  try {
    let overlaps = 0;
    for (let at = 1; ; at += 1) {
      local.close();
      local = installD1TestDatabase();
      setDatabase(createDatabase(watchedBinding(local.sqlite) as never));
      // The second one signs up from start to end just before this step of the first.
      const { second } = await runOverlapping(
        () => signUp("ann@example.com"),
        () => signUp("bo@example.com"),
        at,
      );
      if (second === undefined) break;
      overlaps += 1;
      expect(await local.db.select().from(users), `before step ${at}`).toHaveLength(1);
      expect(await local.db.select().from(orgs), `before step ${at}`).toHaveLength(1);
    }
    expect(overlaps).toBeGreaterThan(5);
  } finally {
    process.env.PAPERBOY_PUBLIC_SIGNUP_ENABLED = "false";
  }
});

test("an installation that somebody has used does not open again when they are gone", async () => {
  local.close();
  local = installD1TestDatabase();
  process.env.PAPERBOY_PUBLIC_SIGNUP_ENABLED = "first";
  try {
    expect((await signUp("owner@example.com")).status).toBe(200);
    await local.db.delete(users);
    expect(await signUpIsOpen()).toBe(false);
    expect((await signUp("stranger@example.com")).status).toBe(400);
  } finally {
    process.env.PAPERBOY_PUBLIC_SIGNUP_ENABLED = "false";
  }
});
