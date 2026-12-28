import { timingSafeEqual } from "node:crypto";

const MAX_KEYS = 5;

function parseKey(raw: string): Buffer | null {
  // Not both alphabets in one key; without either's own characters they agree.
  for (const encoding of ["base64", "base64url"] as const) {
    const key = Buffer.from(raw, encoding);
    if (key.length === 32 && key.toString(encoding) === raw) return key;
  }
  return null;
}

/**
 * The keys in a setting that signs links in mail: 32 bytes each in Base64 or
 * Base64url, separated by commas. The first signs. The others are keys used
 * before, whose links are in mail that has already gone out and must go on
 * working. Returns null unless every one of them is a key.
 */
export function parseSigningKeys(raw: string | undefined): [Buffer, ...Buffer[]] | null {
  if (!raw || raw.length > MAX_KEYS * 45) return null;
  const keys = raw.split(",").map((entry) => parseKey(entry.trim()));
  const [first, ...older] = keys;
  if (!first || keys.length > MAX_KEYS || older.includes(null)) return null;
  return [first, ...(older as Buffer[])];
}

export function sameSignature(actual: Buffer, expected: Buffer): boolean {
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}
