import { Database as SqliteDatabase } from "bun:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { drizzle } from "drizzle-orm/sqlite-proxy";
import { setDatabase, type Database } from "./index";
import * as schema from "./schema";

/**
 * Local D1 stand-in for scripts and tests, backed by bun:sqlite.
 *
 * It mirrors the D1 contract that matters for correctness:
 *  - single statements run independently (autocommit);
 *  - `db.batch([...])` runs atomically in one transaction;
 *  - `db.transaction(...)` is rejected, exactly as D1 rejects BEGIN/SAVEPOINT.
 */
export type LocalDatabase = {
  db: Database;
  /**
   * Same database without the D1 bound-parameter limit. Use ONLY for bulk test
   * fixtures; application code always goes through `db`.
   */
  seed: Database;
  sqlite: SqliteDatabase;
  close: () => void;
};

/** D1 limit: bound parameters per query. Enforced locally so tests catch it. */
export const D1_MAX_BOUND_PARAMETERS = 100;

const TRANSACTION_CONTROL = /^\s*(begin|commit|rollback|savepoint|release)\b/i;

function run(
  sqlite: SqliteDatabase,
  sql: string,
  params: unknown[],
  method: "run" | "all" | "values" | "get",
  enforceParameterLimit = true,
): { rows: unknown[] } {
  if (enforceParameterLimit && params.length > D1_MAX_BOUND_PARAMETERS) {
    throw new Error(
      `D1 allows at most ${D1_MAX_BOUND_PARAMETERS} bound parameters per query (got ${params.length}).`,
    );
  }
  if (TRANSACTION_CONTROL.test(sql)) {
    throw new Error(
      "D1 does not support SQL transaction control statements; use db.batch().",
    );
  }
  const statement = sqlite.query(sql);
  const bound = params as never[];
  switch (method) {
    case "run":
      statement.run(...bound);
      return { rows: [] };
    case "get": {
      const row = statement.values(...bound)[0];
      return { rows: row ?? [] };
    }
    default:
      return { rows: statement.values(...bound) };
  }
}

export function openLocalDatabase(path = ":memory:"): LocalDatabase {
  const sqlite = new SqliteDatabase(path, { create: true, strict: true });
  sqlite.exec("pragma foreign_keys = on");
  sqlite.exec("pragma journal_mode = wal");

  const make = (enforce: boolean) =>
    drizzle(
      async (sql, params, method) => run(sqlite, sql, params, method, enforce),
      async (queries) =>
        sqlite.transaction(() =>
          queries.map((query) =>
            run(sqlite, query.sql, query.params, query.method, enforce),
          ),
        )(),
      { schema },
    ) as unknown as Database;

  return { close: () => sqlite.close(), db: make(true), seed: make(false), sqlite };
}

/** Apply every migration in `migrations/` in order (fresh databases only). */
export function applyLocalMigrations(
  sqlite: SqliteDatabase,
  directory = join(process.cwd(), "migrations"),
): void {
  for (const file of readdirSync(directory).filter((name) => name.endsWith(".sql")).sort()) {
    const statements = readFileSync(join(directory, file), "utf8")
      .split("--> statement-breakpoint")
      .map((statement) => statement.trim())
      .filter(Boolean);
    sqlite.transaction(() => {
      for (const statement of statements) sqlite.exec(statement);
    })();
  }
}

/** Open a migrated in-memory database and install it as the app database. */
export function installTestDatabase(): LocalDatabase {
  const local = openLocalDatabase();
  applyLocalMigrations(local.sqlite);
  setDatabase(local.db);
  return local;
}
