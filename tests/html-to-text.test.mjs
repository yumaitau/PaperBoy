import assert from "node:assert/strict";
import test from "node:test";
import { htmlToText } from "../src/lib/html-to-text.ts";

test("a typical email becomes readable text", () => {
  assert.equal(
    htmlToText(`<!doctype html><html><head><title>T</title><style>p{color:red}</style></head><body>
      <div style="display:none">Preview text</div>
      <table><tr><td><h1>Your   order</h1></td></tr>
      <tr><td><p>Hi Ada,<br>it&rsquo;s on its way. <a href="https://shop.example/track?id=1&amp;x=2">Track it</a>.</p>
      <ul><li>One</li><li>Two <strong>big</strong></li></ul>
      <ol><li>First</li><li>Second</li></ol>
      <table><tr><td>Total</td><td>$10</td></tr></table></td></tr></table>
      <img src="https://p.example/o.gif" alt=""><img src="logo.png" alt="Shop logo">
      <script>alert(1)</script></body></html>`),
    [
      "Your order",
      "",
      "Hi Ada,",
      "it’s on its way. Track it (https://shop.example/track?id=1&x=2).",
      "",
      "- One",
      "- Two big",
      "",
      "1. First",
      "2. Second",
      "",
      "Total $10",
      "",
      "Shop logo",
    ].join("\n"),
  );
});

test("two line breaks make a paragraph, as they look in the HTML", () => {
  for (const [html, text] of [
    ["Dear Ada,<br><br>Your order<br>is ready.", "Dear Ada,\n\nYour order\nis ready."],
    ["One<br>\n<br>\n<br><br>Two", "One\n\nTwo"],
    ["<div>One</div><div><br></div><div>Two</div>", "One\n\nTwo"],
    ["<div>One<br></div><div>Two</div>", "One\nTwo"],
    ["<p>One<br></p><p>Two</p>", "One\n\nTwo"],
  ]) {
    assert.equal(htmlToText(html), text, html);
  }
});

test("links show their address only when it adds something", () => {
  assert.equal(htmlToText('<a href="https://example.com/">example.com</a>'), "example.com");
  assert.equal(htmlToText('<a href="mailto:a@example.com">a@example.com</a>'), "a@example.com");
  assert.equal(htmlToText('<a href="https://example.com/go"><img src="x"></a>'), "https://example.com/go");
  assert.equal(htmlToText('<a href="#top">Top</a> <a href="javascript:x()">Run</a>'), "Top Run");
});

test("preformatted text keeps its layout, and empty mail has no text", () => {
  assert.equal(htmlToText("<p>Code:</p><pre>a\n  b</pre>"), "Code:\n\na\n  b");
  for (const html of ["", "<p> </p>", '<img src="x">', "<style>a{}</style>"]) {
    assert.equal(htmlToText(html), null);
  }
});

test("deeply nested HTML does not overflow the stack", () => {
  const depth = 20_000;
  assert.equal(htmlToText(`${"<div>".repeat(depth)}deep${"</div>".repeat(depth)}`), "deep");
});
