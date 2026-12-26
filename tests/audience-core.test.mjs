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
  readUnsubscribeToken,
  UnsubscribeConfigurationError,
  withUnsubscribeFooter,
} from "../src/lib/unsubscribe-core.ts";

const contactId = "33333333-3333-4333-8333-333333333333";
const key = Buffer.alloc(32, 7);
const orgId = "44444444-4444-4444-8444-444444444444";
const email = "reader@example.net";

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

test("contact CSV takes either column order and skips the blank rows Excel leaves", () => {
  assert.deepEqual(parseContactCsv("Name,Email\r\nAda,ada@example.net\r\n,\r\n\r\n,bo@example.net\r\n,\r\n"), {
    hasNames: true,
    inputRows: 2,
    rows: [
      { email: "ada@example.net", name: "Ada" },
      { email: "bo@example.net", name: null },
    ],
  });
  for (const header of ["name", "email,email", "email,name,name", "email,phone", "name,phone"]) {
    assert.throws(
      () => parseContactCsv(`${header}\na@example.net`),
      (error) => error.issues[0].field === "csv.header",
      header,
    );
  }
});

test("contact CSV errors name the row in the file, counting blank rows", () => {
  assert.throws(
    () => parseContactCsv("email\nada@example.net\n\n\nnot-an-address"),
    (error) => error.issues[0].field === "csv.rows.5.email",
  );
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

test("an unsubscribe token names who was mailed without showing the address", () => {
  const token = createUnsubscribeToken({ contactId, email, key, orgId });
  assert.deepEqual(readUnsubscribeToken({ key, token }), {
    contactId,
    mailed: { email, orgId },
  });
  assert.ok(!Buffer.from(token.split(".")[1], "base64url").includes(email));

  const longest = `${"a".repeat(64)}@${"b".repeat(185)}.com`;
  assert.equal(longest.length, 254);
  assert.equal(
    readUnsubscribeToken({
      key,
      token: createUnsubscribeToken({ contactId, email: longest, key, orgId }),
    }).mailed.email,
    longest,
  );
  for (const bad of [{ contactId: "x" }, { orgId: "x" }, { email: "" }]) {
    assert.throws(
      () => createUnsubscribeToken({ contactId, email, key, orgId, ...bad }),
      TypeError,
    );
  }
});

test("only an untampered PaperBoy unsubscribe token verifies", () => {
  const token = createUnsubscribeToken({ contactId, email, key, orgId });
  const [prefix, encoded] = token.split(".");
  const bytes = Buffer.from(encoded, "base64url");
  for (let index = 0; index < bytes.length; index += 1) {
    const changed = Buffer.from(bytes);
    changed[index] ^= 1;
    assert.equal(
      readUnsubscribeToken({ key, token: `${prefix}.${changed.toString("base64url")}` }),
      null,
    );
  }
  for (const bad of [
    "",
    prefix,
    `${prefix}.`,
    `${prefix}.${bytes.subarray(0, 40).toString("base64url")}`,
    `${token}.`,
    `${token}.extra`,
    `${token}=`,
    `pbunsub_v3.${encoded}`,
    encoded,
  ]) {
    assert.equal(readUnsubscribeToken({ key, token: bad }), null, bad);
  }
  assert.equal(readUnsubscribeToken({ key: Buffer.alloc(32, 8), token }), null);
});

test("links in mail sent before version 2 still verify", () => {
  const token =
    "pbunsub_v1.eyJjb250YWN0X2lkIjoiMTExMTExMTEtMTExMS00MTExLTgxMTEtMTExMTExMTExMTExIiwidiI6MX0.EGN9bDFTFqqxYYSihA6llb_JCVDxAxC2b-TBIio5frE";
  assert.deepEqual(readUnsubscribeToken({ key, token }), {
    contactId: "11111111-1111-4111-8111-111111111111",
    mailed: null,
  });

  const parts = token.split(".");
  const finalCharacter = token.at(-1);
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
  const finalIndex = alphabet.indexOf(finalCharacter);
  assert.equal(finalIndex % 4, 0);
  const nonCanonicalAlias = alphabet[finalIndex + 1];
  for (const bad of [
    `${parts[0]}.${parts[1].slice(0, -1)}A.${parts[2]}`,
    `${token.slice(0, -1)}${nonCanonicalAlias}`,
    `${token}.extra`,
  ]) {
    assert.equal(readUnsubscribeToken({ key, token: bad }), null, bad);
  }
});

test("unsubscribe URLs and fallback footers are provider-neutral", () => {
  const url = createUnsubscribeUrl({
    baseUrl: "https://paperboy.example/base",
    contactId,
    email,
    key,
    orgId,
  });
  const parsed = new URL(url);
  assert.equal(parsed.origin, "https://paperboy.example");
  assert.equal(parsed.pathname, "/unsubscribe");
  assert.equal(
    readUnsubscribeToken({ key, token: parsed.searchParams.get("token") })?.contactId,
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
      () => createUnsubscribeUrl({ baseUrl: badBase, contactId, email, key, orgId }),
      UnsubscribeConfigurationError,
      badBase,
    );
  }
  const loopbackUrl = new URL(
    createUnsubscribeUrl({ baseUrl: "http://127.0.0.1:3000", contactId, email, key, orgId }),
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
