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

test("words that stand apart in the HTML stand apart in the text", () => {
  for (const [html, text] of [
    ["Hello&nbsp;<b>Ada</b>", "Hello Ada"],
    ["<b>Total:</b>&emsp;$5&nbsp;&nbsp;|&nbsp;&nbsp;<i>paid</i>", "Total: $5 | paid"],
    ["<center>One</center><center>Two</center>", "One\nTwo"],
    ['<span style="display:block">One</span><a style="color:red; display: block">Two</a>', "One\nTwo"],
    ["<table><caption>Sizes</caption><tr><td>S</td><td>M</td></tr></table>", "Sizes\nS M"],
    ['<img src="a" alt="One"><img src="b" alt="Two">', "One Two"],
    ['<a href="https://a.example/1"><img src="a"></a><a href="https://a.example/2"><img src="b"></a>', "https://a.example/1 https://a.example/2"],
    ['<a href="https://a.example/1">One</a><b>two</b>', "One (https://a.example/1) two"],
    // Parts of one word, and a full stop after a link, stay together.
    ["<b>W</b>elcome<sup>2</sup>", "Welcome2"],
    ['Read <a href="https://a.example/1">this</a>.', "Read this (https://a.example/1)."],
  ]) {
    assert.equal(htmlToText(html), text, html);
  }
});

test("a list item starts on the line of its bullet, however the editor wrote it", () => {
  assert.equal(
    htmlToText("<ul><li><p>One</p></li><li><p>Two</p></li></ul><ol><li><div>A</div></li><li></li><li>C</li></ol>"),
    "- One\n\n- Two\n\n1. A\n3. C",
  );
  assert.equal(htmlToText("<ul><li></li><li><ul><li>In</li></ul></li></ul>After"), "- In\n\nAfter");
  assert.equal(htmlToText("<ul><li>One</li><li></li></ul>After"), "- One\n\nAfter");
  assert.equal(htmlToText('<ul><li><a href="https://example.com/">example.com</a></li></ul>'), "- example.com");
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

test("a numbered list keeps the numbers that a browser shows", () => {
  assert.equal(htmlToText('<ol start="3"><li>C</li><li>D</li></ol>'), "3. C\n4. D");
  assert.equal(htmlToText('<ol><li>A</li><li value="7">G</li><li>H</li></ol>'), "1. A\n7. G\n8. H");
  assert.equal(htmlToText('<ol start="x"><li value="">A</li><li>B</li></ol>'), "1. A\n2. B");
  assert.equal(htmlToText('<ul><li value="3">A</li></ul>'), "- A");
});
