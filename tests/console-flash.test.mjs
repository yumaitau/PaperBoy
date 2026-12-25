import assert from "node:assert/strict";
import test from "node:test";
import {
  firstSearchParam,
  lookupFlashMessage,
  safeConsoleErrorMessage,
  safeConsoleSearchQuery,
  safeNonNegativeIntParam,
} from "../src/lib/console-flash.ts";
import { parseSuppressionListInput } from "../src/lib/suppression-core.ts";

test("lookupFlashMessage only resolves own keys and blocks Object.prototype lookups", () => {
  const messages = {
    created: "Created.",
    forbidden: "Not allowed.",
  };

  assert.equal(lookupFlashMessage(messages, "created"), "Created.");
  assert.equal(lookupFlashMessage(messages, "forbidden"), "Not allowed.");
  assert.equal(lookupFlashMessage(messages, "unknown"), null);
  assert.equal(lookupFlashMessage(messages, "toString"), null);
  assert.equal(lookupFlashMessage(messages, "constructor"), null);
  assert.equal(lookupFlashMessage(messages, "valueOf"), null);
  assert.equal(lookupFlashMessage(messages, "__proto__"), null);
  assert.equal(lookupFlashMessage(messages, "hasOwnProperty"), null);
  assert.equal(lookupFlashMessage(messages, ["created"]), null);
  assert.equal(lookupFlashMessage(messages, undefined), null);
});

test("firstSearchParam returns only single string query values", () => {
  assert.equal(firstSearchParam("hello"), "hello");
  assert.equal(firstSearchParam(""), "");
  assert.equal(firstSearchParam(["a", "b"]), undefined);
  assert.equal(firstSearchParam(undefined), undefined);
  assert.equal(firstSearchParam(null), undefined);
});

test("safeNonNegativeIntParam parses bounded non-negative integers only", () => {
  assert.equal(safeNonNegativeIntParam("0"), 0);
  assert.equal(safeNonNegativeIntParam("42"), 42);
  assert.equal(safeNonNegativeIntParam("9007199254740991"), 9007199254740991);
  assert.equal(safeNonNegativeIntParam("9007199254740992"), null);
  assert.equal(safeNonNegativeIntParam("999999999999999999999999"), null);
  assert.equal(safeNonNegativeIntParam("-1"), null);
  assert.equal(safeNonNegativeIntParam("1.5"), null);
  assert.equal(safeNonNegativeIntParam(" 5 "), null);
  assert.equal(safeNonNegativeIntParam(["5"]), null);
  assert.equal(safeNonNegativeIntParam(undefined), null);
});

test("safeConsoleErrorMessage strips control characters and preserves surrogate pairs on truncation", () => {
  assert.equal(safeConsoleErrorMessage("  bad\r\ninput\x00 "), "bad input");
  assert.equal(safeConsoleErrorMessage(["bad"]), null);
  assert.equal(safeConsoleErrorMessage("   \t\n "), null);

  const emoji = "🔥"; // 2 UTF-16 code units
  const boundaryInput = `${"a".repeat(299)}${emoji}tail`;
  const truncated = safeConsoleErrorMessage(boundaryInput);
  assert.ok(truncated);
  assert.equal(truncated, `${"a".repeat(299)}…`);
});

test("safeConsoleSearchQuery strips control characters, preserves surrogate pairs, and satisfies suppression filters", () => {
  assert.equal(safeConsoleSearchQuery("  example.net\r\n\x00 "), "example.net");
  assert.equal(safeConsoleSearchQuery(["example.net"]), "");
  assert.equal(safeConsoleSearchQuery("   \t\n "), "");

  const emoji = "🔥"; // 2 UTF-16 code units
  const boundaryInput = `${"a".repeat(253)}${emoji}tail`;
  const truncated = safeConsoleSearchQuery(boundaryInput, 254);
  assert.equal(truncated, "a".repeat(253));

  const parsed = parseSuppressionListInput({
    limit: 500,
    query: safeConsoleSearchQuery(`${"x".repeat(400)}\r\n\x00`, 254),
    reason: null,
  });
  assert.equal(parsed.query, "x".repeat(254));
  assert.equal(safeConsoleErrorMessage("bad\ud800input"), "bad\ufffdinput");
  assert.equal(safeConsoleSearchQuery("bad\ud800query"), "bad\ufffdquery");
});
