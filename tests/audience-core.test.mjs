import assert from "node:assert/strict";
import test from "node:test";
import {
  AudienceError,
  MAX_AUDIENCE_SEARCH_LENGTH,
  parseAudienceSearch,
  parseContactCsv,
  parseCreateAudienceInput,
  parseCreateContactInput,
  parseUpdateContactInput,
} from "../src/lib/audience-core.ts";
import {
  createUnsubscribeToken,
  createUnsubscribeUrl,
  parseUnsubscribeSigningKey,
  UnsubscribeConfigurationError,
  verifyUnsubscribeToken,
  withUnsubscribeFooter,
} from "../src/lib/unsubscribe-core.ts";

const contactId = "33333333-3333-4333-8333-333333333333";
const key = Buffer.alloc(32, 7);

test("unsubscribe signing accepts canonical base64 and base64url keys", () => {
  assert.deepEqual(parseUnsubscribeSigningKey(key.toString("base64")), key);
  assert.deepEqual(parseUnsubscribeSigningKey(key.toString("base64url")), key);
  assert.throws(
    () => parseUnsubscribeSigningKey("not-a-signing-key"),
    /unsubscribe signing is unavailable/i,
  );
});

test("audience and contact input normalize bounded names and plain addresses", () => {
  assert.deepEqual(parseCreateAudienceInput({ name: " Weekly readers " }), {
    name: "Weekly readers",
  });
  assert.deepEqual(
    parseCreateContactInput({ email: " Reader@Example.NET ", name: " Ada " }),
    { email: "reader@example.net", name: "Ada" },
  );
  assert.deepEqual(parseUpdateContactInput({ name: "" }), { name: null });
  assert.throws(
    () => parseUpdateContactInput({ email: "not-an-email" }),
    (error) =>
      error instanceof AudienceError &&
      error.issues.length === 1 &&
      error.issues[0].field === "email",
  );
  assert.throws(
    () => parseUpdateContactInput({}),
    (error) =>
      error instanceof AudienceError &&
      error.issues.length === 1 &&
      error.issues[0].field === "body",
  );
  assert.throws(
    () => parseCreateAudienceInput({ name: "\nWeekly\r\n" }),
    (error) =>
      error instanceof AudienceError &&
      error.issues.some((issue) => issue.field === "name"),
  );
  assert.throws(
    () =>
      parseCreateContactInput({
        email: "reader@example.net",
        name: "\nAda\r\n",
      }),
    (error) =>
      error instanceof AudienceError &&
      error.issues.some((issue) => issue.field === "name"),
  );
});

test("contact CSV validates atomically, supports quotes, and deduplicates by normalized email", () => {
  const parsed = parseContactCsv(
    '\uFEFFemail,name\r\nReader@Example.NET,"Ada, A."\r\nreader@example.net,Ada Lovelace\r\nsecond@example.net,\r\n',
  );
  assert.equal(parsed.inputRows, 3);
  assert.deepEqual(parsed.rows, [
    { email: "reader@example.net", name: "Ada Lovelace" },
    { email: "second@example.net", name: null },
  ]);

  for (const csv of [
    "address\nreader@example.net\n",
    "email,name\ngood@example.net,Ada\nnot-an-email,Bad\n",
    'email,name\n"unterminated,Ada\n',
  ]) {
    assert.throws(
      () => parseContactCsv(csv),
      (error) => error instanceof AudienceError && error.code === "VALIDATION_ERROR",
    );
  }
});

test("contact CSV has no fixed row-count cap", () => {
  const rows = Array.from(
    { length: 1_000 },
    (_, index) => `reader-${index}@example.net`,
  );
  const parsed = parseContactCsv(`email\n${rows.join("\n")}`);
  assert.equal(parsed.inputRows, 1_000);
  assert.equal(parsed.rows.length, 1_000);
});

test("only an untampered PaperBoy unsubscribe token verifies", () => {
  const token = createUnsubscribeToken({ contactId, key });
  assert.equal(verifyUnsubscribeToken({ key, token }), contactId);

  const parts = token.split(".");
  const payloadCharacter = parts[1].at(-1);
  const tamperedPayload = `${parts[0]}.${parts[1].slice(0, -1)}${payloadCharacter === "A" ? "B" : "A"}.${parts[2]}`;
  const finalCharacter = token.at(-1);
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
  const finalIndex = alphabet.indexOf(finalCharacter);
  assert.equal(finalIndex % 4, 0);
  const nonCanonicalAlias = alphabet[finalIndex + 1];
  const tamperedSignature = `${token.slice(0, -1)}${nonCanonicalAlias}`;
  assert.equal(verifyUnsubscribeToken({ key, token: tamperedPayload }), null);
  assert.equal(verifyUnsubscribeToken({ key, token: tamperedSignature }), null);
  assert.equal(verifyUnsubscribeToken({ key, token: `${token}.extra` }), null);
});

test("unsubscribe URLs and fallback footers are provider-neutral", () => {
  const url = createUnsubscribeUrl({
    baseUrl: "https://paperboy.example/base",
    contactId,
    key,
  });
  const parsed = new URL(url);
  assert.equal(parsed.origin, "https://paperboy.example");
  assert.equal(parsed.pathname, "/unsubscribe");
  assert.equal(
    verifyUnsubscribeToken({ key, token: parsed.searchParams.get("token") }),
    contactId,
  );
  assert.deepEqual(
    withUnsubscribeFooter({ html: "<p>Hello</p>", text: "Hello" }),
    {
      html: '<p>Hello</p>\n<p><a href="{{unsubscribe_url}}">Unsubscribe</a></p>',
      text: "Hello\n\nUnsubscribe: {{unsubscribe_url}}",
    },
  );
  assert.equal(
    withUnsubscribeFooter({ html: "{{unsubscribe_url}}", text: null }).html,
    "{{unsubscribe_url}}",
  );
  // Reject non-HTTPS non-loopback URLs, query strings, fragments, and credentials.
  for (const badBase of [
    "http://paperboy.example",
    "https://paperboy.example/?query=1",
    "https://paperboy.example/#fragment",
    "https://user:pass@paperboy.example",
  ]) {
    assert.throws(
      () => createUnsubscribeUrl({ baseUrl: badBase, contactId, key }),
      UnsubscribeConfigurationError,
      badBase,
    );
  }
  const loopbackUrl = new URL(
    createUnsubscribeUrl({ baseUrl: "http://127.0.0.1:3000", contactId, key }),
  );
  assert.equal(loopbackUrl.origin, "http://127.0.0.1:3000");
  assert.equal(loopbackUrl.pathname, "/unsubscribe");
});

test("audience search terms are trimmed, bounded, and case-preserving", () => {
  assert.equal(parseAudienceSearch("  Weekly  "), "Weekly");
  assert.equal(parseAudienceSearch("Ann"), "Ann");
  assert.equal(parseAudienceSearch(""), null);
  assert.equal(parseAudienceSearch("   "), null);
  assert.equal(parseAudienceSearch(undefined), null);
  assert.equal(parseAudienceSearch(null), null);
  assert.equal(parseAudienceSearch(42), null);
  assert.equal(parseAudienceSearch(["weekly"]), null);
  assert.equal(
    parseAudienceSearch("x".repeat(MAX_AUDIENCE_SEARCH_LENGTH + 40)).length,
    MAX_AUDIENCE_SEARCH_LENGTH,
  );
  const emojiBoundary = parseAudienceSearch(
    `${"x".repeat(MAX_AUDIENCE_SEARCH_LENGTH - 1)}🚀`,
  );
  assert.equal(emojiBoundary.length, MAX_AUDIENCE_SEARCH_LENGTH - 1);
  assert.equal(emojiBoundary.isWellFormed(), true);
  assert.equal(parseAudienceSearch(" %_\\ "), "%_\\");
  assert.equal(parseAudienceSearch("  news\r\n\x00letter "), "news letter");
  assert.throws(
    () => parseCreateContactInput({ email: "reader@example.net\t" }),
    (error) => error instanceof AudienceError && error.code === "VALIDATION_ERROR",
  );
});
