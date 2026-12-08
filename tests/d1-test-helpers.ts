import { setDatabase, type Database } from "../src/db";
import type { LocalDatabase } from "../src/db/local";

/**
 * Install a database proxy that runs `before` once, immediately before the next
 * `db.batch(...)`. D1 has no row locks, so this is how tests reproduce a
 * concurrent writer committing between a read-check and the guarded batch.
 */
export function interleaveBeforeNextBatch(
  local: LocalDatabase,
  before: () => Promise<void>,
): { fired: () => boolean; restore: () => void } {
  let pending = true;
  const proxy = new Proxy(local.db, {
    get(target, property, receiver) {
      if (property === "batch") {
        return async (statements: Parameters<Database["batch"]>[0]) => {
          if (pending) {
            pending = false;
            await before();
          }
          return target.batch(statements);
        };
      }
      const value = Reflect.get(target, property, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as Database;
  setDatabase(proxy);
  return {
    fired: () => !pending,
    restore: () => setDatabase(local.db),
  };
}

/** Every column of every row, read directly from SQLite, for exact before/after comparisons. */
export function snapshotRows(local: LocalDatabase, query: string, ...params: unknown[]) {
  return local.sqlite.query(query).all(...(params as never[]));
}
