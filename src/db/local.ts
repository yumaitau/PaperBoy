import { Database as SqliteDatabase } from "bun:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createDatabase, setDatabase, type Database } from "./index";
import { createSqliteD1Binding } from "./sqlite-d1";

/**
 * Local D1 stand-in for scripts and tests, backed by bun:sqlite.
 *
 * It mirrors the D1 contract that matters for correctness:
 *  - single statements run independently (autocommit);
 *  - `db.batch([...])` runs atomically in one transaction;
 *  - `db.transaction(...)` is rejected, exactly as D1 rejects BEGIN/SAVEPOINT;
 *  - queries go through the production D1 driver (see `./sqlite-d1`).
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

export function openLocalDatabase(path = ":memory:"): LocalDatabase {
  const sqlite = new SqliteDatabase(path, { create: true, strict: true });
  sqlite.exec("pragma foreign_keys = on");
  sqlite.exec("pragma journal_mode = wal");

  const make = (enforceLimits: boolean) =>
    createDatabase(createSqliteD1Binding(sqlite, { enforceLimits }));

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
