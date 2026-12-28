import { openSignUp } from "./support/console";
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { createHmac } from "node:crypto";
import { eq } from "drizzle-orm";
import type { LocalDatabase } from "../src/db/local";
import { users, verifications } from "../src/db/schema";
import { forgetTrustedDevices } from "../src/lib/auth-rate-limits";
import { installD1TestDatabase } from "./d1-test-helpers";
import { frameworkRequest } from "./support/framework-request";

setDefaultTimeout(60_000);
let local: LocalDatabase;
let client = 0;
beforeAll(() => {
  openSignUp();
  local = installD1TestDatabase();
});
afterAll(() => local.close());

/** A browser with its own cookies. Each request has an address of its own, as limits are not the point. */
function browser() {
  const cookies = new Map<string, string>();
  const post = async (path: string, body: object) => {
    const { POST } = await import("../src/app/api/auth/[...all]/route");
    const { origin } = new URL(process.env.BETTER_AUTH_URL!);
    const response = await POST(
      frameworkRequest(
        new Request(`${origin}/api/auth${path}`, {
          body: JSON.stringify(body),
          headers: {
            "cf-connecting-ip": `192.0.2.${(client += 1)}`,
            "content-type": "application/json",
            cookie: [...cookies].map(([name, value]) => `${name}=${value}`).join("; "),
            origin,
          },
          method: "POST",
        }),
      ),
    );
    for (const line of response.headers.getSetCookie()) {
      const [, name, value] = /^([^=]+)=([^;]*)/.exec(line)!;
      if (!value || /max-age=0/i.test(line)) cookies.delete(name!);
      else cookies.set(name!, value);
    }
    const text = await response.text();
    return { body: text.startsWith("{") ? JSON.parse(text) : null, status: response.status };
  };
  const closeSession = () => {
    for (const name of [...cookies.keys()]) if (name.includes("session")) cookies.delete(name);
  };
  return { closeSession, post };
}

/** RFC 6238, for the link an authenticator app would scan. */
function code(uri: string): string {
  const bits = [...new URL(uri).searchParams.get("secret")!.replace(/=+$/, "")]
    .map((letter) => "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567".indexOf(letter).toString(2).padStart(5, "0"))
    .join("");
  const key = Buffer.from(bits.match(/.{8}/g)!.map((byte) => parseInt(byte, 2)));
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30_000)));
  const digest = createHmac("sha1", key).update(counter).digest();
  return String((digest.readUInt32BE(digest[19]! & 15) & 0x7fffffff) % 1_000_000).padStart(6, "0");
}

const password = "correct horse battery staple";

/** Somebody with a second factor, at their desk, and a laptop they have trusted. */
async function deskAndLaptop() {
  const email = `${crypto.randomUUID()}@example.com`;
  const desk = browser();
  await desk.post("/sign-up/email", { email, name: "Ann", password });
  const enrol = async () => {
    const { totpURI } = (await desk.post("/two-factor/enable", { password })).body;
    expect((await desk.post("/two-factor/verify-totp", { code: code(totpURI) })).status).toBe(200);
    return totpURI as string;
  };
  const uri = await enrol();
  const laptop = browser();
  await laptop.post("/sign-in/email", { email, password });
  expect((await laptop.post("/two-factor/verify-totp", { code: code(uri), trustDevice: true })).status).toBe(200);
  const laptopIsAsked = async (current = password) => {
    laptop.closeSession();
    const { body } = await laptop.post("/sign-in/email", { email, password: current });
    return body.twoFactorRedirect === true;
  };
  expect(await laptopIsAsked()).toBe(false);
  return { desk, email, enrol, laptopIsAsked };
}

test("setting up the second factor afresh ends the trust in every device", async () => {
  const { desk, enrol, laptopIsAsked } = await deskAndLaptop();
  // A wrong password changes nothing.
  expect((await desk.post("/two-factor/disable", { password: "not the password" })).status).toBe(400);
  expect(await laptopIsAsked()).toBe(false);
  expect((await desk.post("/two-factor/disable", { password })).status).toBe(200);
  await enrol();
  expect(await laptopIsAsked()).toBe(true);
});

test("so does another password, and nobody else's devices are forgotten", async () => {
  const lost = await deskAndLaptop();
  const other = await deskAndLaptop();
  const newPassword = "another long password";
  const changed = await lost.desk.post("/change-password", {
    currentPassword: password,
    newPassword,
    revokeOtherSessions: true,
  });
  expect(changed.status).toBe(200);
  expect(await lost.laptopIsAsked(newPassword)).toBe(true);
  expect(await other.laptopIsAsked()).toBe(false);
});

test("only the trust is forgotten, not a sign-in under way", async () => {
  const { email } = await deskAndLaptop();
  const [user] = await local.db.select().from(users).where(eq(users.email, email));
  const waiting = browser();
  await waiting.post("/sign-in/email", { email, password });
  const kinds = async () =>
    (await local.db.select().from(verifications).where(eq(verifications.value, user!.id)))
      .map(({ identifier }) => /^(?:2fa|trust-device)(?=-)/.exec(identifier)?.[0])
      .toSorted();
  expect(await kinds()).toEqual(["2fa", "trust-device"]);
  await forgetTrustedDevices(user!.id);
  expect(await kinds()).toEqual(["2fa"]);
});

test("an open session cannot be used to try passwords", async () => {
  const { desk } = await deskAndLaptop();
  for (const guess of ["a wrong password", password]) {
    expect((await desk.post("/verify-password", { password: guess })).status).toBe(404);
  }
});
