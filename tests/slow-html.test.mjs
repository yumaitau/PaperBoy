import assert from "node:assert/strict";
import test from "node:test";
import { deliveredText } from "../src/lib/html-to-text.ts";
import { rewriteMimeCidReferences } from "../src/lib/mime-content-ids.ts";

test("HTML made to be slow to read does not hold up opening or sending an email", () => {
  // parse5 before 8.1.1 took 8 seconds over a tag like this, and four times as
  // long for each doubling, whenever a person opened a stranger's email.
  const attributes = Array.from({ length: 55_000 }, (_, index) => `a${index}=1`).join(" ");
  const html = `<a ${attributes}>Track my parcel</a>`;
  const started = performance.now();
  assert.equal(rewriteMimeCidReferences(html, new Map([["logo", "data:,"]])), html);
  assert.match(deliveredText({ html, text: null }), /Track my parcel/);
  assert.ok(performance.now() - started < 3_000, `took ${Math.round(performance.now() - started)} ms`);
});
