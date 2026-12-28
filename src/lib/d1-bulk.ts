import { sql, type SQL } from "drizzle-orm";
import { db } from "@/db";

/**
 * Bulk helpers for D1, which allows at most 100 bound parameters per
 * statement. Large row sets travel as one JSON text parameter per statement
 * and are expanded in SQL with `json_each`, so a 10k-row import is a few dozen
 * statements in one atomic `db.batch`, not thousands.
 */
export type BatchStatement = Parameters<typeof db.batch>[0][number];

const MAX_CHUNK_BYTES = 64 * 1024;
const MAX_CHUNK_ROWS = 500;
const encoder = new TextEncoder();

/** Split `items` into JSON array strings bounded by size and row count. */
export function jsonChunks<T>(items: readonly T[]): string[] {
  const chunks: string[] = [];
  let current: string[] = [];
  let bytes = 2;
  for (const item of items) {
    const encoded = JSON.stringify(item) ?? "null";
    const size = encoder.encode(encoded).length + 1;
    if (
      current.length > 0 &&
      (current.length >= MAX_CHUNK_ROWS || bytes + size > MAX_CHUNK_BYTES)
    ) {
      chunks.push(`[${current.join(",")}]`);
      current = [];
      bytes = 2;
    }
    current.push(encoded);
    bytes += size;
  }
  if (current.length > 0) chunks.push(`[${current.join(",")}]`);
  return chunks;
}

/** A subquery over a JSON array of scalars, for `inArray(column, jsonValues(...))`. */
export function jsonValues(values: readonly unknown[]): SQL {
  return sql`(select value from json_each(${JSON.stringify(values)}))`;
}

/** A subquery over a pre-encoded JSON array chunk from `jsonChunks(...)`. */
export function jsonValuesChunk(chunk: string): SQL {
  return sql`(select value from json_each(${chunk}))`;
}

/** A random v4 UUID generated inside SQLite (for INSERT ... SELECT rows). */
export const sqlUuid = sql.raw(
  `lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' || ` +
    `substr(hex(randomblob(2)), 2) || '-' || ` +
    `substr('89ab', 1 + (random() & 3), 1) || ` +
    `substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6)))`,
);

/** Run statements in one atomic D1 batch; an empty list is a no-op. */
export async function runBatch(statements: BatchStatement[]): Promise<void> {
  if (statements.length === 0) return;
  await db.batch(statements as [BatchStatement, ...BatchStatement[]]);
}
