/**
 * Lower-case A-Z only. Unlike `toLowerCase()`, the result always has the same
 * length, so positions found in it are valid in the original: "İ" lower-cases to
 * two characters, which shifts everything after it. It also folds exactly the
 * letters that HTML tag names and SQLite's `lower()` treat as equal.
 */
export function asciiLower(value: string): string {
  return value.replace(/[A-Z]+/g, (letters) => letters.toLowerCase());
}
