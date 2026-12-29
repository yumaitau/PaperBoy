import assert from "node:assert/strict";
import test from "node:test";
import {
  ClickTrackingError,
  createClickTrackingSignature,
  createClickTrackingUrl,
  extractHtmlLinks,
  isTrackableUrl,
  parseTrackingSubdomain,
  parseUpdateDomainClickTrackingInput,
  rewriteHtmlLinks,
  rewriteHtmlLinksForMessage,
  verifyClickTrackingSignature,
} from "../src/lib/click-tracking-core.ts";
import { handleClickTrackingRedirectRequest } from "../src/lib/click-tracking-http.ts";

const key = Buffer.alloc(32, 9);
const messageId = "11111111-1111-4111-8111-111111111111";
const otherMessageId = "22222222-2222-4222-8222-222222222222";
const target = "https://example.com/welcome?edition=morning";

test("click-tracking setting input is strict", () => {
  assert.deepEqual(
    parseUpdateDomainClickTrackingInput({ enabled: true }),
    { enabled: true },
  );
  assert.deepEqual(parseUpdateDomainClickTrackingInput({ tracking_subdomain: "" }), { trackingSubdomain: null });
  assert.deepEqual(
    parseUpdateDomainClickTrackingInput({
      enabled: true,
      tracking_subdomain: "Click.Example.com.",
    }),
    { enabled: true, trackingSubdomain: "click.example.com" },
  );
  for (const value of [
    {},
    { enabled: "true" },
    { enabled: false, orgId: "x" },
    { enabled: true, tracking_subdomain: "not a host!!" },
  ]) {
    assert.throws(
      () => parseUpdateDomainClickTrackingInput(value),
      ClickTrackingError,
    );
  }
});

test("tracking subdomains normalise to lowercase hostnames", () => {
  assert.equal(parseTrackingSubdomain(undefined), null);
  assert.equal(parseTrackingSubdomain(""), null);
  assert.equal(
    parseTrackingSubdomain("Click.Example.com."),
    "click.example.com",
  );
  assert.equal(parseTrackingSubdomain("not a host!!"), null);
  assert.equal(parseTrackingSubdomain("localhost"), null);
  assert.equal(parseTrackingSubdomain("127.0.0.1"), null);
  assert.equal(parseTrackingSubdomain("click.example.com\n"), null);
});

test("click-tracking signatures bind one message to one URL", () => {
  const signature = createClickTrackingSignature({
    key,
    messageId,
    targetUrl: target,
  });
  assert.equal(
    verifyClickTrackingSignature({
      key,
      messageId,
      signature,
      targetUrl: target,
    }),
    true,
  );
  assert.equal(
    verifyClickTrackingSignature({
      key,
      messageId: otherMessageId,
      signature,
      targetUrl: target,
    }),
    false,
  );
  assert.equal(
    verifyClickTrackingSignature({
      key,
      messageId,
      signature,
      targetUrl: "https://example.com/other",
    }),
    false,
  );
  assert.equal(
    verifyClickTrackingSignature({
      key,
      messageId,
      signature: `${signature.slice(0, -1)}A`,
      targetUrl: target,
    }),
    false,
  );
});

test("click-tracking URL is first-party with the target as a query param", () => {
  const url = createClickTrackingUrl({
    baseUrl: "https://mail.example.com/app",
    key,
    messageId,
    targetUrl: target,
  });
  const parsed = new URL(url);
  assert.equal(parsed.origin, "https://mail.example.com");
  assert.match(
    parsed.pathname,
    new RegExp(`^/c/${messageId}/[A-Za-z0-9_-]+$`),
  );
  assert.equal(parsed.searchParams.get("u"), target);
});

test("link rewriting touches only absolute http(s) links", () => {
  const html = [
    '<a href="https://example.com/a">A</a>',
    "<a href='http://example.net/b'>B</a>",
    '<a href="mailto:reader@example.com">Mail</a>',
    '<a href="/relative">Relative</a>',
    '<img src="https://example.com/pixel.gif" />',
  ].join(" ");
  const { html: rewritten, rewritten: count } = rewriteHtmlLinks({
    html,
    rewrite: (to) => `https://mail.example.com/c/1/sig?u=${encodeURIComponent(to)}`,
  });
  assert.equal(count, 2);
  assert.match(rewritten, /\/c\/1\/sig\?u=/);
  assert.ok(rewritten.includes("mailto:reader@example.com"));
  assert.ok(rewritten.includes('href="/relative"'));
  assert.ok(rewritten.includes('src="https://example.com/pixel.gif"'));
});

test("already-signed redirects are never double-wrapped", () => {
  const signed = `https://mail.example.com/c/${messageId}/abc123?u=${encodeURIComponent(target)}`;
  const { html, rewritten } = rewriteHtmlLinks({
    html: `<a href="${signed}">Again</a>`,
    rewrite: () => "https://mail.example.com/c/never",
  });
  assert.equal(rewritten, 0);
  assert.ok(html.includes(signed));
});

test("leaving is not tracked as a click", () => {
  const leave = "https://paperboy.example.com/unsubscribe?token=pbunsub_v2.abc";
  const html = `<a href="https://shop.example.com/">Shop</a><a href="${leave}">Unsubscribe</a>`;
  const rewritten = rewriteHtmlLinks({ html, rewrite: () => "https://tracked.example/" });
  assert.ok(rewritten.html.includes(`<a href="${leave}">Unsubscribe</a>`));
  assert.equal(rewritten.rewritten, 1);
  assert.deepEqual(extractHtmlLinks(html), ["https://shop.example.com/"]);
});

test("message helper rewrites with a verifiable signature", () => {
  const { html, rewritten } = rewriteHtmlLinksForMessage({
    baseUrl: "https://mail.example.com",
    html: `<p><a href="${target}">Read</a></p>`,
    key,
    messageId,
  });
  assert.equal(rewritten, 1);
  const href = html.match(/href="([^"]+)"/)?.[1];
  assert.ok(href);
  const parsed = new URL(href.replaceAll("&amp;", "&"));
  const signature = parsed.pathname.split("/").at(-1) ?? "";
  assert.equal(
    verifyClickTrackingSignature({
      key,
      messageId,
      signature,
      targetUrl: target,
    }),
    true,
  );
});

test("default sends leave hrefs untouched", () => {
  const html = `<p><a href="${target}">Read</a></p>`;
  const { rewritten } = rewriteHtmlLinks({ html, rewrite: (to) => to });
  // Identity rewrite still counts trackable links; callers skip rewriting
  // entirely when the domain flag is off, so the stored body keeps hrefs.
  assert.equal(rewritten, 1);
  assert.ok(html.includes(target));
});

test("non-http targets are never trackable", () => {
  for (const value of [
    "mailto:a@b.com",
    "tel:+61000000000",
    "javascript:alert(1)",
    "data:text/html,<p>x</p>",
    "/relative/path",
    "cid:image001",
    "https://example.com/\r\nSet-Cookie: a=1",
    "https://user:pass@example.com/path",
    "https://trusted.com@evil.example/path",
    `https://example.com/${"a".repeat(2040)}`,
  ]) {
    assert.equal(isTrackableUrl(value), false);
  }
  assert.equal(isTrackableUrl("https://example.com"), true);
  assert.equal(isTrackableUrl("http://example.com"), true);
});

test("HTML entities in anchor hrefs are decoded before signing and link tags are untouched", () => {
  const html = [
    '<head><link rel="stylesheet" href="https://example.com/app.css"></head>',
    '<body><a href="https://example.com/path?a=1&amp;b=2">Open</a></body>',
  ].join("");
  const { html: rewritten, rewritten: count } = rewriteHtmlLinksForMessage({
    baseUrl: "https://mail.example.com",
    html,
    key,
    messageId,
  });

  assert.equal(count, 1);
  assert.ok(
    rewritten.includes('<link rel="stylesheet" href="https://example.com/app.css">'),
  );
  const anchorHref = rewritten.match(/<a href="([^"]+)">Open<\/a>/)?.[1];
  assert.ok(anchorHref);
  const parsed = new URL(anchorHref.replaceAll("&amp;", "&"));
  const expectedTarget = "https://example.com/path?a=1&b=2";
  assert.equal(parsed.searchParams.get("u"), expectedTarget);
  const signature = parsed.pathname.split("/").at(-1) ?? "";
  assert.equal(
    verifyClickTrackingSignature({
      key,
      messageId,
      signature,
      targetUrl: expectedTarget,
    }),
    true,
  );
});

test("click-tracking redirects ASCII-encode non-ASCII Unicode target URLs in Location", async () => {
  const unicodeTarget = "https://example.com/hello—world/café?q=über";
  const sig = createClickTrackingSignature({
    key,
    messageId,
    targetUrl: unicodeTarget,
  });
  let recordedTarget = null;
  const response = await handleClickTrackingRedirectRequest(
    { messageId, signature: sig, targetUrl: unicodeTarget },
    {
      record: async (input) => {
        recordedTarget = input.targetUrl;
        return verifyClickTrackingSignature({ key, ...input });
      },
    },
  );
  assert.equal(response.status, 302);
  assert.equal(recordedTarget, unicodeTarget);
  assert.equal(
    response.headers.get("location"),
    "https://example.com/hello%E2%80%94world/caf%C3%A9?q=%C3%BCber",
  );
});

test("link rewriting ignores href-like text embedded inside other quoted attributes", () => {
  const html =
    '<a title="see href=\'https://decoy.example/x\'" data-href="https://ignored.example/y" href="https://real.example/z">Go</a>';
  const { html: rewritten, rewritten: count } = rewriteHtmlLinks({
    html,
    rewrite: (to) => `https://mail.example.com/c/1/sig?u=${encodeURIComponent(to)}`,
  });
  assert.equal(count, 1);
  assert.ok(rewritten.includes('title="see href=\'https://decoy.example/x\'"'));
  assert.ok(rewritten.includes('data-href="https://ignored.example/y"'));
  assert.ok(
    rewritten.includes(
      'href="https://mail.example.com/c/1/sig?u=https%3A%2F%2Freal.example%2Fz"',
    ),
  );
});

test("link rewriting skips HTML comments and raw-text tags, rewrites area tags, and runs in linear time", async () => {
  const html = [
    '<!-- <a href="https://commented.example/skip">skip</a> -->',
    '<style>.a::after { content: "<a href=\\"https://style.example/skip\\">"; }</style>',
    '<script>const x = \'<a href="https://script.example/skip">x</a>\';</script>',
    '<article href="https://article.example/skip"><area href="https://area.example/map" /></article>',
  ].join("");
  const { html: rewritten, rewritten: count } = rewriteHtmlLinks({
    html,
    rewrite: (to) => `https://mail.example.com/c/1/sig?u=${encodeURIComponent(to)}`,
  });
  assert.equal(count, 1);
  assert.ok(rewritten.includes("https://commented.example/skip"));
  assert.ok(rewritten.includes("https://style.example/skip"));
  assert.ok(rewritten.includes("https://script.example/skip"));
  assert.ok(rewritten.includes("https://article.example/skip"));
  assert.ok(
    rewritten.includes(
      'href="https://mail.example.com/c/1/sig?u=https%3A%2F%2Farea.example%2Fmap"',
    ),
  );

  // Pathological unclosed <a tags must complete in linear time (not O(n^2)).
  const pathological = "<a ".repeat(20_000);
  const started = performance.now();
  const res = rewriteHtmlLinks({ html: pathological, rewrite: (to) => to });
  const elapsedMs = performance.now() - started;
  assert.equal(res.rewritten, 0);
  assert.equal(res.html, pathological);
  assert.ok(elapsedMs < 250, `expected linear-time link scan, took ${elapsedMs}ms`);

  // Invalid click redirect fallback also suppresses Referer.
  const fallback = await handleClickTrackingRedirectRequest(
    { messageId, signature: "bad", targetUrl: "javascript:alert(1)" },
    { record: async () => true },
  );
  assert.equal(fallback.status, 404);
  assert.equal(fallback.headers.get("referrer-policy"), "no-referrer");
});

test("extractHtmlLinks extracts only trackable anchor/area hrefs and ignores stylesheets, comments, scripts, and data-href", () => {
  const html = [
    '<head><link rel="stylesheet" href="https://fonts.example.com/font.css"></head>',
    '<!-- <a href="https://commented.example/skip">skip</a> -->',
    '<style>.x { background: url("https://style.example/skip"); }</style>',
    '<script>const u = \'<a href="https://script.example/skip">x</a>\';</script>',
    '<a data-href="https://data-attr.example/skip" href="https://example.com/read?a=1&amp;b=2">Read</a>',
    '<a href="https://user:pass@secret.example/skip">Creds</a>',
    '<a href="http:not-a-valid-url">Bad</a>',
    '<area href="https://example.com/map" />',
    '<a href="https://example.com/read?a=1&amp;b=2">Duplicate</a>',
  ].join("");

  assert.deepEqual(extractHtmlLinks(html), [
    "https://example.com/read?a=1&b=2",
    "https://example.com/map",
  ]);
  assert.equal(isTrackableUrl("https://example.com/read "), false);
  assert.equal(isTrackableUrl(" https://example.com/read"), false);
});

test("link rewriting and extraction ignore fake tags and comment markers inside ordinary tag attributes", () => {
  const html = [
    '<div title="<a href=\'https://fake-in-attr.example/x\'>">Text</div>',
    '<div data-note="<!--"><a href="https://real-after-attr.example/y">Go</a></div>',
  ].join("");
  const { html: rewritten, rewritten: count } = rewriteHtmlLinks({
    html,
    rewrite: (to) => `https://mail.example.com/c/1/sig?u=${encodeURIComponent(to)}`,
  });
  assert.equal(count, 1);
  assert.ok(rewritten.includes('title="<a href=\'https://fake-in-attr.example/x\'>"'));
  assert.ok(
    rewritten.includes(
      'href="https://mail.example.com/c/1/sig?u=https%3A%2F%2Freal-after-attr.example%2Fy"',
    ),
  );
  assert.deepEqual(extractHtmlLinks(html), ["https://real-after-attr.example/y"]);
});

test("letters that change length when lower-cased do not shift link positions", () => {
  // "İ".toLowerCase() is two characters long.
  const html =
    '<P>İstanbul İİİ</P><A HREF="https://example.com/a">Bir</A><!-- İ --><a href="https://example.com/b">İki</a>';
  assert.deepEqual(extractHtmlLinks(html), [
    "https://example.com/a",
    "https://example.com/b",
  ]);
  assert.deepEqual(
    rewriteHtmlLinks({ html, rewrite: (to) => `${to}?tracked` }),
    {
      html: html
        .replace("example.com/a", "example.com/a?tracked")
        .replace("example.com/b", "example.com/b?tracked"),
      rewritten: 2,
    },
  );
});

test("unescaped query parameters that look like entities keep their names", () => {
  // Browsers leave "&currency=" alone in an attribute; body text rules would
  // turn it into a currency sign.
  const query = "a=1&currency=AUD&region=au&section=2&copy=3&notify=4&times=5&lt=6";
  const html = `<a href="https://shop.example/p?${query}">Open</a><a href="https://shop.example/?x=1&amp;copy;=2">Two</a>`;
  const targets = [];
  rewriteHtmlLinks({ html, rewrite: (url) => (targets.push(url), "https://t.example/") });
  assert.deepEqual(targets, [`https://shop.example/p?${query}`, "https://shop.example/?x=1&copy;=2"]);
  assert.deepEqual(extractHtmlLinks(html), targets);
});

test("links are found where a browser finds them, and nothing else changes", () => {
  const link = (url) => `https://t.example/?u=${encodeURIComponent(url)}`;
  const one = "https://example.com/1";
  const two = "https://example.com/2";
  for (const [html, expected] of [
    // Minified HTML leaves the quotes out.
    [`<a class=x href=${one}>go</a>`, `<a class=x href="${link(one)}">go</a>`],
    // A quote too many is part of a name, and does not hide what follows.
    [`<td width="100""><a href="${one}">go</a>`, `<td width="100""><a href="${link(one)}">go</a>`],
    [`<a href="${one}"">go</a> "<a href="${two}">`, `<a href="${link(one)}"">go</a> "<a href="${link(two)}">`],
    // These comments have ended, whatever they look like.
    [`<!--><a href="${one}">go</a><!-- x --!><a href='${two}'>`, `<!--><a href="${link(one)}">go</a><!-- x --!><a href='${link(two)}'>`],
    // Text that shows how to write a link.
    [`<textarea><a href="${one}"></textarea><a HREF = "${two}">`, `<textarea><a href="${one}"></textarea><a HREF = "${link(two)}">`],
    // The first of two counts.
    [`<a href="${one}" href="${two}">`, `<a href="${link(one)}" href="${two}">`],
    // Places are counted right after line ends and characters of two units.
    [`🎉\r\n<p>\r🎉</p>\r\n<a\r\n href="${one}"\r\n>🎉</a>`, `🎉\r\n<p>\r🎉</p>\r\n<a\r\n href="${link(one)}"\r\n>🎉</a>`],
  ]) {
    assert.equal(rewriteHtmlLinks({ html, rewrite: link }).html, expected);
  }
});
