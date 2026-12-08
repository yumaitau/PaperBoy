import type { BatchItem, BatchResponse } from "drizzle-orm/batch";
import type { BaseSQLiteDatabase } from "drizzle-orm/sqlite-core";
import { drizzle as drizzleD1 } from "drizzle-orm/d1";
import * as schema from "./schema";

/**
 * PaperBoy's database handle. Production runs on Cloudflare D1 (binding `DB`).
 * Local scripts and tests may install a libsql/SQLite handle with `setDatabase`.
 * Both speak the SQLite dialect, so queries are written once.
 */
export type Database = BaseSQLiteDatabase<"async", unknown, typeof schema> & {
  /**
   * Run statements atomically in one implicit transaction (D1 batch). This is
   * the only multi-statement atomicity D1 offers; `transaction()` is rejected.
   */
  batch<U extends BatchItem<"sqlite">, T extends Readonly<[U, ...U[]]>>(
    batch: T,
  ): Promise<BatchResponse<T>>;
};

let installed: Database | null = null;
const perBinding = new WeakMap<object, Database>();

/** Install an explicit database handle (local scripts and tests). */
export function setDatabase(database: Database | null): void {
  installed = database;
}

function workerEnvBinding(): D1Database | null {
  // `cloudflare:workers` exposes bindings at module scope inside the Workers
  // runtime. Outside it (scripts, tests) the global is absent.
  const env = (globalThis as { __PAPERBOY_ENV__?: { DB?: D1Database } })
    .__PAPERBOY_ENV__;
  return env?.DB ?? null;
}

/** Bind the Worker env once per isolate; called by every Worker entry handler. */
export function bindWorkerEnv(env: { DB?: D1Database }): void {
  (globalThis as { __PAPERBOY_ENV__?: unknown }).__PAPERBOY_ENV__ = env;
}

export function getDatabase(): Database {
  if (installed) return installed;
  const binding = workerEnvBinding();
  if (!binding) {
    throw new Error(
      "PaperBoy database unavailable: bind D1 as `DB` or call setDatabase().",
    );
  }
  let database = perBinding.get(binding);
  if (!database) {
    database = drizzleD1(binding, { schema }) as unknown as Database;
    perBinding.set(binding, database);
  }
  return database;
}

/**
 * Lazy proxy so existing `import { db } from "@/db"` call sites keep working.
 * Resolution happens per property access, after the Worker env is bound.
 */
export const db: Database = new Proxy({} as Database, {
  get(_target, property) {
    const target = getDatabase() as unknown as Record<PropertyKey, unknown>;
    const value = target[property];
    return typeof value === "function" ? value.bind(target) : value;
  },
});

export { schema };
