/** Somebody who lost their password, or their authenticator, gets back in. */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { openSignUp } from "./support/console";
import type { LocalDatabase } from "../src/db/local";
import { accounts, sessions, twoFactors, users } from "../src/db/schema";
import { letBackIn } from "../scripts/let-back-in.mjs";
import { installD1TestDatabase } from "./d1-test-helpers";

const { POST } = await import("../src/app/api/auth/[...all]/route");
const origin = new URL(process.env.BETTER_AUTH_URL!).origin;
const OLD = "the forgotten one";
let local: LocalDatabase;
let client = 0;

async function ask(path: string, body: object) {
  const response = await POST(
    new Request(`${origin}/api/auth${path}`, {
      body: JSON.stringify(body),
      headers: { "cf-connecting-ip": `198.51.100.${(client += 1)}`, "content-type": "application/json", origin },
      method: "POST",
    }),
  );
  return { body: await response.json(), status: response.status };
}
const signIn = (email: string, password: string) => ask("/sign-in/email", { email, password });
/** As `cf d1 query` does, and what the last statement answers. */
function run(sql: string) {
  const statements = sql.split(";\n").map((statement) => statement.replace(/;$/, ""));
  for (const statement of statements.slice(0, -1)) local.sqlite.query(statement).run();
  return (local.sqlite.query(statements.at(-1)!).get() as { result: string }).result;
}

beforeEach(async () => {
  openSignUp();
  local = installD1TestDatabase();
  for (const email of ["ann@example.com", "o'neil@example.com"]) {
    expect((await ask("/sign-up/email", { email, name: "Somebody", password: OLD })).status).toBe(200);
  }
});
afterEach(() => local.close());

test("a new password works, the old one and every session do not, and nobody else notices", async () => {
  const { password, sql } = await letBackIn(" Ann@Example.com ");
  expect(sql).not.toContain(password);
  expect(run(sql)).toStartWith("Done.");
  expect(await local.db.select().from(sessions)).toHaveLength(1);
  expect((await signIn("ann@example.com", OLD)).status).toBe(401);
  expect((await signIn("ann@example.com", password)).status).toBe(200);
  expect((await signIn("o'neil@example.com", OLD)).status).toBe(200);
});

test("an address with a quote, and one whose sign-up failed halfway", async () => {
  const quoted = await letBackIn("o'neil@example.com");
  run(quoted.sql);
  expect((await signIn("o'neil@example.com", quoted.password)).status).toBe(200);

  await local.db.delete(accounts);
  const { password, sql } = await letBackIn("ann@example.com");
  run(sql);
  expect((await signIn("ann@example.com", password)).status).toBe(200);
  expect(await local.db.select().from(accounts)).toHaveLength(1);
});

test("the authenticator stays unless it is lost as well", async () => {
  const [ann] = (await local.db.select().from(users)).filter(({ email }) => email === "ann@example.com");
  await local.db.insert(twoFactors).values({
    backupCodes: "x", failedVerificationCount: 5, id: "t", lockedUntil: new Date("2090-01-01"), secret: "x", userId: ann.id,
  });
  await local.db.update(users).set({ twoFactorEnabled: true });
  const first = await letBackIn("ann@example.com");
  run(first.sql);
  expect((await signIn("ann@example.com", first.password)).body).toMatchObject({ twoFactorRedirect: true });
  expect((await local.db.select().from(twoFactors))[0]).toMatchObject({ failedVerificationCount: 0, lockedUntil: null });

  const second = await letBackIn("ann@example.com", { withoutAuthenticator: true });
  run(second.sql);
  expect((await signIn("ann@example.com", second.password)).body).toHaveProperty("user");
  expect(await local.db.select().from(twoFactors)).toHaveLength(0);
});

test("a wrong address changes nothing and says so", async () => {
  const before = local.sqlite.query("select * from accounts").all();
  expect(run((await letBackIn("nobody@example.com", { withoutAuthenticator: true })).sql)).toStartWith("Nobody signs in");
  expect(local.sqlite.query("select * from accounts").all()).toEqual(before);
  expect(await local.db.select().from(sessions)).toHaveLength(2);
  for (const address of [undefined, "", "ann", "ann@example.com; drop table users"]) {
    await expect(letBackIn(address)).rejects.toThrow("Give the email address");
  }
});
