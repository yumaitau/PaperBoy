import assert from "node:assert/strict";
import test from "node:test";
import { parse } from "parse5";
import {
  hasRemoteContent,
  templateBrowserPreviewDocument,
} from "../src/lib/template-browser-preview.ts";

test("browser preview loads authored images without allowing scripts", () => {
  const document = templateBrowserPreviewDocument(
    '<img src="https://images.example.test/postcard.png"><script>alert(1)</script>',
  );

  assert.match(document, /img-src data: blob: https: http:/);
  assert.match(document, /font-src data: https: http:/);
  assert.match(document, /style-src 'unsafe-inline' https: http:/);
  assert.match(document, /default-src 'none'/);
  assert.doesNotMatch(document, /script-src/);
  assert.match(document, /referrer" content="no-referrer/);
});

test("browser preview keeps a complete HTML document out of a nested body", () => {
  const authored = `<!DOCTYPE html>
<html>
  <head><title>Certs that lapse</title><style>h1{color:navy}</style></head>
  <body><h1>Platform / Training</h1></body>
</html>`;
  const document = templateBrowserPreviewDocument(authored);

  assert.match(document, /<!DOCTYPE html>/);
  assert.match(document, /<h1>Platform \/ Training<\/h1>/);
  assert.match(document, /Content-Security-Policy/);
  assert.doesNotMatch(document, /<body>\s*<!DOCTYPE html>/i);
});

test("browser preview strips PaperBoy open-tracking pixels while keeping authored images", () => {
  const messageId = "123e4567-e89b-42d3-a456-426614174000";
  const signature = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef0123456789_";
  const pixel = `<img alt="" height="1" src="https://mail.example.test/o/${messageId}/${signature}.gif" width="1" />`;
  const authored = '<img alt="Logo" src="https://images.example.test/logo.png">';

  const document = templateBrowserPreviewDocument(
    `<!DOCTYPE html><html><body><p>Hello</p>${authored}${pixel}</body></html>`,
  );

  assert.doesNotMatch(document, /\/o\/123e4567-e89b-42d3-a456-426614174000\//i);
  assert.match(document, /https:\/\/images\.example\.test\/logo\.png/);
});

test("browser preview injects CSP into the real head and ignores comments, attributes, and pre-head scripts", () => {
  const commented = templateBrowserPreviewDocument(
    '<!DOCTYPE html><!-- <head> --><html><head><script>alert(1)</script></head><body>Hi</body></html>',
  );
  assert.match(
    commented,
    /<!-- <head> --><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy"/,
  );

  const attributed = templateBrowserPreviewDocument(
    '<!DOCTYPE html><html><body title="<head>"><p>Hi</p></body></html>',
  );
  assert.match(
    attributed,
    /^<!DOCTYPE html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy"[^>]+><meta name="referrer" content="no-referrer"><\/head><body title="<head>">/,
  );

  const preHeadScript = templateBrowserPreviewDocument(
    '<!DOCTYPE html><html lang="en" data-x=">"><script>alert(1)</script><head></head><body>Hi</body></html>',
  );
  assert.match(
    preHeadScript,
    /<html lang="en" data-x=">"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy"[^>]+><meta name="referrer" content="no-referrer"><\/head><script>alert\(1\)<\/script>/,
  );
});

test("browser preview blocks base/form hijacking in CSP and strips meta refresh tags", () => {
  const document = templateBrowserPreviewDocument(
    '<!DOCTYPE html><html><head><meta http-equiv="refresh" content="0;url=https://evil.test"><meta http-equiv=Refresh content="1;url=/app"></head><body><p>Safe</p></body></html>',
  );

  assert.match(document, /base-uri 'none'/);
  assert.match(document, /form-action 'none'/);
  assert.doesNotMatch(document, /http-equiv\s*=\s*["']?\s*refresh/i);
  assert.match(document, /<p>Safe<\/p>/);
});

test("browser preview strips meta refresh and tracking pixels even when earlier attributes contain '>'", () => {
  const messageId = "123e4567-e89b-42d3-a456-426614174000";
  const signature = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef0123456789_";
  const document = templateBrowserPreviewDocument(
    `<!DOCTYPE html><html><head><meta name="a>b" http-equiv="refresh" content="0;url=https://evil.test"></head><body><img alt="x>y" src="https://mail.example.test/o/${messageId}/${signature}.gif" /><p>Visible</p></body></html>`,
  );

  assert.doesNotMatch(document, /http-equiv="refresh"/i);
  assert.doesNotMatch(document, /\/o\/123e4567-e89b-42d3-a456-426614174000\//i);
  assert.match(document, /<p>Visible<\/p>/);

  // Unquoted and whitespace-padded quoted open-tracking pixel URLs are also stripped.
  const variants = templateBrowserPreviewDocument(
    `<!DOCTYPE html><html><body><img src=https://mail.example.test/o/${messageId}/${signature}.gif><img src=" https://mail.example.test/o/${messageId}/${signature}.gif "><img src=https://mail.example.test/o/${messageId}/${signature}.gif?cache=1/><meta http-equiv=refresh/><p>Clean</p></body></html>`,
  );
  assert.doesNotMatch(variants, /\/o\/123e4567-e89b-42d3-a456-426614174000\//i);
  assert.doesNotMatch(variants, /http-equiv=refresh/i);
  assert.match(variants, /<p>Clean<\/p>/);
});

test("browser preview sanitization runs in linear time on pathological unclosed tags", () => {
  const pathological = `${"<img alt='x' ".repeat(10_000)}<meta http-equiv="refresh" content="0;url=https://evil.test">`;
  const start = performance.now();
  const output = templateBrowserPreviewDocument(pathological);
  const elapsedMs = performance.now() - start;
  assert.ok(elapsedMs < 500, `expected linear-time scan (<500ms), got ${elapsedMs.toFixed(1)}ms`);
  assert.match(output, /Content-Security-Policy/);

  const unclosedTail = `${"<meta name='a' ".repeat(10_000)}tail`;
  const startUnclosed = performance.now();
  const outputUnclosed = templateBrowserPreviewDocument(unclosedTail);
  const elapsedUnclosedMs = performance.now() - startUnclosed;
  assert.ok(
    elapsedUnclosedMs < 500,
    `expected linear-time scan on unclosed tail (<500ms), got ${elapsedUnclosedMs.toFixed(1)}ms`,
  );
  assert.match(outputUnclosed, /tail/);
});

test("browser preview strips entity-encoded meta refresh and entity- or whitespace-obfuscated open-tracking pixels", () => {
  const messageId = "123e4567-e89b-42d3-a456-426614174000";
  const signature = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef0123456789_";
  const document = templateBrowserPreviewDocument(
    [
      '<!DOCTYPE html><html><head>',
      '<meta http-equiv="&#114;efresh" content="0;url=https://evil.test">',
      '<meta http-equiv="&#x52;efresh" content="0;url=https://evil.test">',
      '<meta http-equiv="&#114efresh" content="0;url=https://evil.test">',
      "</head><body>",
      `<img src="https://mail.example.test/o/${messageId}/${signature}&#46;gif">`,
      `<img src="https://mail.example.test/o/${messageId}/${signature}&period;gif">`,
      `<img src="https://mail.example.test/o/${messageId}/${signature}&#10;.gif">`,
      '<img src="https://images.example.test/hero.png">',
      "<p>Safe</p></body></html>",
    ].join(""),
  );

  assert.doesNotMatch(document, /evil\.test/);
  assert.doesNotMatch(document, /123e4567-e89b-42d3-a456-426614174000/);
  assert.match(document, /https:\/\/images\.example\.test\/hero\.png/);
  assert.match(document, /<p>Safe<\/p>/);
});

test("preview strips open-tracking pixels embedded in img srcset and picture source srcset", () => {
  const pixel = `https://mail.example.test/o/123e4567-e89b-42d3-a456-426614174000/${"a".repeat(43)}.gif`;
  const document = templateBrowserPreviewDocument(
    `<picture><source srcset="https://images.example.test/a.png 1x, ${pixel} 2x"><img srcset="${pixel} 1x" src="https://images.example.test/fallback.png"></picture><img src="https://images.example.test/safe.png" srcset="https://images.example.test/safe-2x.png 2x">`,
  );
  assert.doesNotMatch(document, /123e4567-e89b-42d3-a456-426614174000/);
  assert.match(document, /safe-2x\.png/);
});

test("preview strips meta refresh and tracking pixels even after '<!--' inside tag attributes and zero-padded numeric entities", () => {
  const messageId = "123e4567-e89b-42d3-a456-426614174000";
  const signature = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef0123456789_";
  const document = templateBrowserPreviewDocument(
    [
      '<!DOCTYPE html><html><head>',
      '<div title="<!--"></div>',
      '<meta http-equiv="refresh" content="0;url=https://evil-after-attr-comment.test">',
      '<meta http-equiv="&#000000000114;efresh" content="0;url=https://evil-zero-padded.test">',
      "</head><body>",
      `<div data-x="<!--"><img src="https://mail.example.test/o/${messageId}/${signature}.gif"><p>Safe</p></div>`,
      "</body></html>",
    ].join(""),
  );
  assert.doesNotMatch(document, /evil-after-attr-comment\.test/);
  assert.doesNotMatch(document, /evil-zero-padded\.test/);
  assert.doesNotMatch(document, /123e4567-e89b-42d3-a456-426614174000/);
  assert.match(document, /<p>Safe<\/p>/);
});

test("mail from strangers can be shown without fetching anything", () => {
  for (const html of ['<p>Hi</p><img src="https://t.example/x.gif">', "<html><head></head><body>Hi</body></html>"]) {
    const document = templateBrowserPreviewDocument(html, { received: true, remoteContent: false });
    const [policy] = document.match(/default-src[^"]*/);
    assert.doesNotMatch(policy, /https?:/);
    assert.match(document, /<base target="_blank">/);
    // The policy only covers what comes after it.
    assert.ok(document.indexOf("Content-Security-Policy") < document.indexOf("Hi"));
  }
});

/** Pictures that a browser would fetch, as no policy covers them. parse5 reads HTML as browsers do. */
function unguardedPictures(html) {
  const found = [];
  let guarded = false;
  const visit = (node, inHead) => {
    const attribute = (name) => node.attrs?.find((attr) => attr.name === name)?.value;
    if (node.tagName === "meta" && inHead && attribute("http-equiv") === "Content-Security-Policy") {
      guarded = true;
    }
    if (node.tagName === "img" && !guarded) found.push(attribute("src"));
    for (const child of node.childNodes ?? []) visit(child, node.tagName === "head");
  };
  visit(parse(html), false);
  return found;
}

test("no way of writing a document gets a picture in before the policy", () => {
  const picture = '<img src="https://t.example/x.gif">';
  const rest = "<html lang=en><head><style>p { color: red }</style></head><body class=mail><p>Hi</p></body></html>";
  for (const start of [
    "<!doctype html>",
    `<!doctype html><!-->${picture}-->`,
    `<!doctype html><!--->${picture}-->`,
    `<!doctype html><!-- --!>${picture}-->`,
    `<!doctype html><!x ">${picture}<p title=">`,
    `<!doctype html><?x ">${picture}<p title=">`,
    `<!doctype html x=">${picture}<p title=">`,
    `<html x='>' ">${picture}<p title=">`,
    `<!doctype html><html><!-->${picture}-->`,
    `<!doctype html><html><head x=">${picture}<p title=">`,
  ]) {
    const document = templateBrowserPreviewDocument(start + rest, { received: true, remoteContent: false });
    assert.deepEqual(unguardedPictures(document), [], start);
  }
  // The message still looks as it was written.
  const html = parse(templateBrowserPreviewDocument(`<!doctype html>${rest}`, { received: true }))
    .childNodes.find(({ tagName }) => tagName === "html");
  const [head, body] = html.childNodes.filter(({ tagName }) => tagName);
  assert.deepEqual(html.attrs, [{ name: "lang", value: "en" }]);
  assert.deepEqual(body.attrs, [{ name: "class", value: "mail" }]);
  assert.equal(head.childNodes.at(-1).childNodes[0].value, "p { color: red }");
});

test("remote content is recognised so that people can ask for it", () => {
  for (const html of [
    '<img src="https://t.example/x.gif">',
    "<img src=//t.example/x.gif>",
    "<td background='http://t.example/x.png'>",
    '<div style="background:url( https://t.example/x.png )">',
    '<link rel="stylesheet" href="https://t.example/x.css">',
  ]) {
    assert.equal(hasRemoteContent(html), true, html);
  }
  for (const html of ["<p>Hi</p>", '<a href="https://example.com">Site</a>', '<img src="cid:logo">', '<img src="data:image/gif;base64,R0lG">']) {
    assert.equal(hasRemoteContent(html), false, html);
  }
});
