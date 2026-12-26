import "./support/console";
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { eq } from "drizzle-orm";
import type { LocalDatabase } from "../src/db/local";
import { orgs, users } from "../src/db/schema";
import { installD1TestDatabase } from "./d1-test-helpers";

/** The forms limit what can be typed, but anybody can post to these addresses. */
setDefaultTimeout(60_000);
let local: LocalDatabase;
let client = 0;
beforeAll(() => {
  local = installD1TestDatabase();
});
afterAll(() => local.close());

/** What a route gets on Workers: the framework's wrapper, which cannot be copied whole. */
const wrapped = (request: Request) =>
  new Proxy(request, {
    get(target, name) {
      const value = Reflect.get(target, name, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });

async function post(path: string, body: object, cookie = "") {
  const { POST } = await import("../src/app/api/auth/[...all]/route");
  const origin = new URL(process.env.BETTER_AUTH_URL!).origin;
  const response = await POST(
    wrapped(
      new Request(`${origin}/api/auth${path}`, {
        body: JSON.stringify(body),
        headers: {
          // Each from its own address, as the limit on attempts is not the point.
          "cf-connecting-ip": `192.0.2.${(client += 1)}`,
          "content-type": "application/json",
          cookie,
          origin,
        },
        method: "POST",
      }),
    ),
  );
  return {
    cookie: response.headers.getSetCookie().map((value) => value.split(";")[0]).join("; "),
    status: response.status,
    text: await response.text(),
  };
}
const password = "correct horse battery staple";
const signUp = (profile: object) =>
  post("/sign-up/email", { email: `${crypto.randomUUID()}@example.com`, name: "Ann", password, ...profile });

test("an account cannot be created with a name or address of any length", async () => {
  for (const profile of [
    { name: "n".repeat(121) },
    { name: "n".repeat(50_000) },
    { name: " \n\u202e " },
    { email: `${"e".repeat(400)}@example.com` },
  ]) {
    const reply = await signUp(profile);
    expect(reply.status).toBe(400);
    expect(reply.text).toContain("INVALID_PROFILE");
  }
  expect(await local.db.select().from(users)).toEqual([]);
  expect(await local.db.select().from(orgs)).toEqual([]);
});

test("a request to sign in or up is read only as far as one could need", async () => {
  for (const path of ["/sign-up/email", "/sign-in/email", "/two-factor/verify-totp"]) {
    expect((await post(path, { junk: "x".repeat(70_000) })).status).toBe(413);
  }
});

test("a name is stored on one line and in one direction", async () => {
  const email = `${crypto.randomUUID()}@example.com`;
  const { cookie, status } = await signUp({ email, name: "  Zoë\r\nBcc: x\u202etxt.exe " });
  expect(status).toBe(200);
  const stored = async () => (await local.db.select().from(users).where(eq(users.email, email)))[0]!;
  expect((await stored()).name).toBe("Zoë Bcc: x txt.exe");

  // The same goes for a change, which leaves everything else as it was.
  expect((await post("/update-user", { name: "x".repeat(200) }, cookie)).status).toBe(400);
  for (const image of ["javascript:alert(1)", "//example.com/a.png", `https://a/${"x".repeat(3_000)}`]) {
    expect((await post("/update-user", { image }, cookie)).status).toBe(400);
  }
  const before = await stored();
  expect((await post("/update-user", { name: "Zoë\tNair" }, cookie)).status).toBe(200);
  expect((await post("/update-user", { timezone: "Europe/Paris" }, cookie)).status).toBe(200);
  expect(await stored()).toEqual({
    ...before,
    name: "Zoë Nair",
    timezone: "Europe/Paris",
    updatedAt: expect.any(Date),
  });
});
