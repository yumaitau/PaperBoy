import assert from "node:assert/strict";
import test from "node:test";
import { attachmentDownloadResponse } from "../src/lib/attachment-download.ts";

for (const filename of ["report.txt", "文件.txt", "résumé 📄.pdf", "100% ('draft')*.txt", 'quoted"back\\slash.txt', "bad\r\nInjected: x\u0000.txt", "\ud800.txt", ""]) {
  test(`attachment download encodes ${JSON.stringify(filename)} safely`, async () => {
    const bytes = new TextEncoder().encode("attachment bytes");
    const response = attachmentDownloadResponse({ bytes, contentType: "application/octet-stream", filename });
    assert.equal(response.status, 200);
    assert.equal(await response.text(), "attachment bytes");
    assert.equal(response.headers.get("Content-Type"), "application/octet-stream");
    assert.equal(response.headers.get("Cache-Control"), "private, max-age=3600");
    assert.equal(response.headers.get("Content-Security-Policy"), "default-src 'none'; sandbox");
    assert.equal(response.headers.get("X-Content-Type-Options"), "nosniff");
    const disposition = response.headers.get("Content-Disposition");
    assert.match(disposition, /^attachment; filename="[\x20-\x21\x23-\x5b\x5d-\x7e]+"; filename\*=UTF-8''[A-Za-z0-9!#$&+.^_`|~%\-]+$/);
    assert.equal(
      decodeURIComponent(disposition.split("filename*=UTF-8''")[1]),
      filename.toWellFormed().replace(/[\u0000-\u001f\u007f]/g, "") || "attachment",
    );
  });
}

test("ASCII downloads retain a readable fallback name and sanitize slashes", () => {
  const response = attachmentDownloadResponse({ bytes: new Uint8Array(), contentType: "text/plain", filename: "report.txt" });
  assert.equal(response.headers.get("Content-Disposition"), "attachment; filename=\"report.txt\"; filename*=UTF-8''report.txt");

  const withSlash = attachmentDownloadResponse({ bytes: new Uint8Array(), contentType: "text/plain", filename: "q1/report.txt" });
  assert.equal(withSlash.headers.get("Content-Disposition"), "attachment; filename=\"q1_report.txt\"; filename*=UTF-8''q1%2Freport.txt");

  for (const dot of [".", ".."]) {
    const dotResponse = attachmentDownloadResponse({ bytes: new Uint8Array(), contentType: "text/plain", filename: dot });
    assert.equal(
      dotResponse.headers.get("Content-Disposition"),
      "attachment; filename=\"attachment\"; filename*=UTF-8''attachment",
    );
  }
});

test("attachment download suppresses referer and sanitizes control-char or oversized media types", () => {
  const valid = attachmentDownloadResponse({
    bytes: new Uint8Array(),
    contentType: "text/plain; charset=utf-8",
    filename: "note.txt",
  });
  assert.equal(valid.headers.get("Content-Type"), "text/plain; charset=utf-8");
  assert.equal(valid.headers.get("Referrer-Policy"), "no-referrer");

  for (const badType of [
    "text/plain\r\n; charset=utf-8",
    "text/plain\n; charset=utf-8",
    "text/plain\u0000",
    `text/plain; p=${"a".repeat(260)}`,
  ]) {
    const res = attachmentDownloadResponse({
      bytes: new Uint8Array(),
      contentType: badType,
      filename: "note.txt",
    });
    assert.equal(res.headers.get("Content-Type"), "application/octet-stream");
    assert.equal(res.headers.get("Referrer-Policy"), "no-referrer");
  }
});

test("attachment download bounds overly long filenames without splitting surrogates and replaces whitespace-only names", () => {
  const splitSurrogate = `${"a".repeat(254)}📄.pdf`;
  const longRes = attachmentDownloadResponse({
    bytes: new Uint8Array(),
    contentType: "application/pdf",
    filename: splitSurrogate,
  });
  const longDisposition = longRes.headers.get("Content-Disposition");
  assert.equal(
    decodeURIComponent(longDisposition.split("filename*=UTF-8''")[1]),
    "a".repeat(254),
  );

  for (const blank of ["   ", "\t  \r\n "]) {
    const blankRes = attachmentDownloadResponse({
      bytes: new Uint8Array(),
      contentType: "text/plain",
      filename: blank,
    });
    assert.equal(
      blankRes.headers.get("Content-Disposition"),
      "attachment; filename=\"attachment\"; filename*=UTF-8''attachment",
    );
  }
});
