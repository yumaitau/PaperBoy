import assert from "node:assert/strict";
import test from "node:test";
import { configuredPasskeys } from "../src/lib/passkey-configuration.ts";

test("passkeys bind WebAuthn to one explicit HTTPS origin and RP ID", () => {
  assert.deepEqual(
    configuredPasskeys({
      PAPERBOY_PASSKEY_ORIGIN: "https://mail.internal.example.com",
      PAPERBOY_PASSKEY_RP_ID: "internal.example.com",
    }),
    {
      origin: "https://mail.internal.example.com",
      rpID: "internal.example.com",
      rpName: "PaperBoy",
    },
  );
});

test("passkeys reject insecure public origins and unrelated RP IDs", () => {
  assert.throws(
    () => configuredPasskeys({ BETTER_AUTH_URL: "http://paperboy.example.com" }),
    /HTTPS origin/,
  );
  assert.throws(
    () => configuredPasskeys({ PAPERBOY_PASSKEY_ORIGIN: "not a url" }),
    /HTTPS origin/,
  );
  assert.throws(
    () =>
      configuredPasskeys({
        PAPERBOY_PASSKEY_ORIGIN: "https://user:pass@paperboy.example.com",
      }),
    /HTTPS origin/,
  );
  assert.throws(
    () =>
      configuredPasskeys({
        PAPERBOY_PASSKEY_ORIGIN: "https://paperboy.example.com",
        PAPERBOY_PASSKEY_RP_ID: "attacker.example.net",
      }),
    /must equal the passkey origin host/,
  );
  assert.equal(
    configuredPasskeys({ BETTER_AUTH_URL: "http://127.0.0.1:3000" }).rpID,
    "127.0.0.1",
  );
  // Production refuses insecure loopback origins and bare-TLD parent RP IDs.
  assert.throws(
    () =>
      configuredPasskeys({
        BETTER_AUTH_URL: "http://127.0.0.1:3000",
        NODE_ENV: "production",
      }),
    /HTTPS origin/,
  );
  assert.throws(
    () =>
      configuredPasskeys({
        NODE_ENV: "production",
        PAPERBOY_PASSKEY_ORIGIN: "http://localhost:3000",
      }),
    /HTTPS origin/,
  );
  assert.throws(
    () =>
      configuredPasskeys({
        PAPERBOY_PASSKEY_ORIGIN: "https://paperboy.example.com",
        PAPERBOY_PASSKEY_RP_ID: "com",
      }),
    /must equal the passkey origin host/,
  );
  // Overlong RP ID (>253 chars) and numeric IP-suffix parent RP IDs are rejected.
  const longHost = `${"a".repeat(60)}.${"b".repeat(60)}.${"c".repeat(60)}.${"d".repeat(60)}.example.com`;
  assert.throws(
    () =>
      configuredPasskeys({
        PAPERBOY_PASSKEY_ORIGIN: `https://${longHost}`,
        PAPERBOY_PASSKEY_RP_ID: longHost,
      }),
    /must equal the passkey origin host/,
  );
  assert.throws(
    () =>
      configuredPasskeys({
        PAPERBOY_PASSKEY_ORIGIN: "https://192.0.2.1",
        PAPERBOY_PASSKEY_RP_ID: "0.2.1",
      }),
    /must equal the passkey origin host/,
  );
});
