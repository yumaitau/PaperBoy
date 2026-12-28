/**
 * D1 refuses a row, or one string, over 2,000,000 bytes, and only in production:
 * its local runtime stores it. This is what the content of a row may take, which
 * leaves room for IDs, dates, and what PaperBoy adds, such as a footer.
 */
export const MAX_ROW_CONTENT_BYTES = 1_950_000;

// Not Buffer, which the template editor would not have in a browser.
const encoder = new TextEncoder();

/** Bytes that these values take in one row. Lists and objects are stored as JSON. */
export function contentBytes(...values: unknown[]): number {
  return values.reduce<number>(
    (total, value) =>
      value === null || value === undefined
        ? total
        : total + encoder.encode(typeof value === "string" ? value : JSON.stringify(value)).length,
    0,
  );
}

/** As much of the text as fits, never ending in half a character. */
export function fitBytes(text: string, maxBytes: number): string {
  if (contentBytes(text) <= maxBytes) return text;
  const { read } = encoder.encodeInto(text, new Uint8Array(Math.max(0, maxBytes)));
  return text.slice(0, read);
}
