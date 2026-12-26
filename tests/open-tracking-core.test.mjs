import assert from "node:assert/strict";
import test from "node:test";
import {
  appendOpenTrackingPixel,
  createOpenTrackingSignature,
  createOpenTrackingUrl,
  OpenTrackingConfigurationError,
  OpenTrackingSettingsError,
  openTrackingPublicUrl,
  parseOpenTrackingSigningKey,
  parseUpdateOpenTrackingInput,
  verifyOpenTrackingSignature,
} from "../src/lib/open-tracking-core.ts";

const key = Buffer.alloc(32, 7);
const messageId = "11111111-1111-4111-8111-111111111111";
const otherMessageId = "22222222-2222-4222-8222-222222222222";

test("open-tracking setting input is strict", () => {
  assert.deepEqual(parseUpdateOpenTrackingInput({ enabled: true }), {
    enabled: true,
  });
  for (const value of [{}, { enabled: "true" }, { enabled: false, orgId: "x" }]) {
    assert.throws(
      () => parseUpdateOpenTrackingInput(value),
      OpenTrackingSettingsError,
    );
  }
});

test("open-tracking signing requires a dedicated canonical 32-byte key", () => {
  assert.deepEqual(parseOpenTrackingSigningKey(key.toString("base64")), key);
  const urlKey = Buffer.from(
    "00fbff0102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d",
    "hex",
  );
  assert.deepEqual(parseOpenTrackingSigningKey(urlKey.toString("base64url")), urlKey);
  for (const value of [
    undefined,
    "",
    Buffer.alloc(31).toString("base64"),
    "not base64",
    `${urlKey.toString("base64url")}=`,
  ]) {
    assert.throws(
      () => parseOpenTrackingSigningKey(value),
      OpenTrackingConfigurationError,
    );
  }
});

test("open-tracking public URLs require HTTPS outside local development", () => {
  assert.equal(
    openTrackingPublicUrl("https://paperboy.example/app").origin,
    "https://paperboy.example",
  );
  assert.throws(
    () => openTrackingPublicUrl("http://paperboy.example"),
    OpenTrackingConfigurationError,
  );
  assert.throws(
    () => openTrackingPublicUrl("https://paperboy.example/#fragment"),
    OpenTrackingConfigurationError,
  );
  assert.throws(
    () => openTrackingPublicUrl("https://paperboy.example/?query=1"),
    OpenTrackingConfigurationError,
  );
  for (const padded of [
    " https://paperboy.example",
    "https://paperboy.example ",
    "https://paperboy.example\n",
    "https://paperboy.example\t/app",
  ]) {
    assert.throws(
      () => openTrackingPublicUrl(padded),
      OpenTrackingConfigurationError,
    );
  }
});

test("open-tracking signatures are bound to one message", () => {
  const signature = createOpenTrackingSignature({ key, messageId });
  assert.equal(
    verifyOpenTrackingSignature({ key, messageId, signature }),
    true,
  );
  assert.equal(
    verifyOpenTrackingSignature({ key, messageId: otherMessageId, signature }),
    false,
  );
  assert.equal(
    verifyOpenTrackingSignature({
      key,
      messageId,
      signature: `${signature.slice(0, -1)}A`,
    }),
    false,
  );
  const previous = process.env.PAPERBOY_OPEN_TRACKING_SIGNING_KEY;
  delete process.env.PAPERBOY_OPEN_TRACKING_SIGNING_KEY;
  try {
    assert.equal(
      verifyOpenTrackingSignature({ messageId, signature }),
      false,
    );
  } finally {
    if (previous !== undefined) {
      process.env.PAPERBOY_OPEN_TRACKING_SIGNING_KEY = previous;
    }
  }
});

test("open-tracking URL is first-party and the pixel is inserted before body close", () => {
  const url = createOpenTrackingUrl({
    baseUrl: "https://mail.example.com/app",
    key,
    messageId,
  });
  const parsed = new URL(url);
  assert.equal(parsed.origin, "https://mail.example.com");
  assert.match(parsed.pathname, new RegExp(`^/o/${messageId}/[A-Za-z0-9_-]+\\.gif$`));

  const html = appendOpenTrackingPixel({
    html: "<html><body><p>Edition</p></body></html>",
    url,
  });
  assert.match(html, /<p>Edition<\/p><img /);
  assert.ok(html.indexOf("<img ") < html.indexOf("</body>"));
  assert.match(html, /aria-hidden="true"/);

  const withComment = appendOpenTrackingPixel({
    html: "<html><body><!-- </body> --><p>Edition</p></body></html>",
    url,
  });
  assert.ok(withComment.indexOf("<img ") > withComment.indexOf("<p>Edition</p>"));
  assert.ok(withComment.indexOf("<img ") < withComment.lastIndexOf("</body>"));

  const withTrailingComment = appendOpenTrackingPixel({
    html: "<html><body><p>Edition</p></body><!-- </body> --></html>",
    url,
  });
  assert.ok(withTrailingComment.indexOf("<img ") < withTrailingComment.indexOf("</body><!-- </body> -->"));
  assert.ok(withTrailingComment.includes("<!-- </body> -->"));

  const withScriptBody = appendOpenTrackingPixel({
    html: '<html><body><script>const x = "</body>";</script><p>Hi</p></body></html>',
    url,
  });
  assert.ok(withScriptBody.indexOf("<img ") > withScriptBody.indexOf("<p>Hi</p>"));

  const withAttrBody = appendOpenTrackingPixel({
    html: '<html><body><div title="</body>" data-note="<!--"><p>Hi</p></div></body></html>',
    url,
  });
  assert.ok(withAttrBody.includes('title="</body>"'));
  assert.ok(withAttrBody.indexOf("<img ") > withAttrBody.indexOf("</div>"));
  assert.ok(withAttrBody.indexOf("<img ") < withAttrBody.lastIndexOf("</body>"));
});

test("letters that change length when lower-cased do not shift the pixel", () => {
  const url = createOpenTrackingUrl({
    baseUrl: "https://mail.example.com",
    key,
    messageId,
  });
  // "İ".toLowerCase() is two characters long.
  const html = appendOpenTrackingPixel({
    html: "<html><body><p>İstanbul İİİ</p></BODY></html>",
    url,
  });
  assert.match(html, /^<html><body><p>İstanbul İİİ<\/p><img [^>]+>\n<\/BODY><\/html>$/);
});

test("the pixel goes before the end of the body, also after a stray quote or in capitals", () => {
  const url = "https://mail.example.com/o/x.gif";
  for (const [before, after] of [
    ['<body><td width="1"">It\'s</td>', "</body></html>"],
    ["<BODY><!-- </body> --><textarea></body></textarea>", "</BODY\n></HTML>"],
    ["<body>a</body><p>b", "</body>"],
  ]) {
    const html = appendOpenTrackingPixel({ html: before + after, url });
    assert.ok(html.startsWith(`${before}<img src="${url}"`), html);
    assert.ok(html.endsWith(`/>\n${after}`), html);
  }
});
