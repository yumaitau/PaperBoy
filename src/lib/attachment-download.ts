const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const SAFE_MEDIA_TYPE =
  /^[!#$%&'*+.^_`|~0-9A-Za-z-]+\/[!#$%&'*+.^_`|~0-9A-Za-z-]+(?:[ \t]*;[ \t]*[!#$%&'*+.^_`|~0-9A-Za-z-]+=(?:[!#$%&'*+.^_`|~0-9A-Za-z-]+|"[\x20\x21\x23-\x5b\x5d-\x7e]*"))*$/;

function safeContentType(value: string): string {
  if (CONTROL_CHARS.test(value) || value.length > 255) {
    return "application/octet-stream";
  }
  const trimmed = value.trim();
  return SAFE_MEDIA_TYPE.test(trimmed) ? trimmed : "application/octet-stream";
}

/** Build a download response with an ASCII header and an RFC 8187 UTF-8 name. */
export function attachmentDownloadResponse(attachment: {
  bytes: Uint8Array;
  /** Signed-in downloads pass "no-store", so that none outlives the session. */
  cacheControl?: "private, no-store";
  contentType: string;
  filename: string;
}): Response {
  const cleaned = attachment.filename
    .toWellFormed()
    .replace(/[\u0000-\u001f\u007f]/g, "");
  let bounded = cleaned.slice(0, 255);
  if (/[\ud800-\udbff]$/.test(bounded)) {
    bounded = bounded.slice(0, -1);
  }
  const filename =
    bounded.trim().length > 0 && bounded !== "." && bounded !== ".."
      ? bounded
      : "attachment";
  const fallback = filename.replace(/[^\x20-\x7e]|["\\/]/g, "_");
  const encoded = encodeURIComponent(filename).replace(
    /['()*]/g,
    (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return new Response(new Uint8Array(attachment.bytes), {
    headers: {
      "Cache-Control": attachment.cacheControl ?? "private, max-age=3600",
      "Content-Disposition": `attachment; filename="${fallback}"; filename*=UTF-8''${encoded}`,
      "Content-Security-Policy": "default-src 'none'; sandbox",
      "Content-Type": safeContentType(attachment.contentType),
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
    },
    status: 200,
  });
}
