import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { openLocalDatabase } from "@/db/local";

/**
 * PaperBoy migrations on Cloudflare D1.
 *
 * Production and preview databases are migrated with the Cloudflare CLI:
 *
 *   cf d1 migrations apply --dir migrations <database-id>
 *
 * For local development this script applies `migrations/*.sql` to a SQLite
 * file through the local D1 stand-in, recording applied files in
 * `d1_migrations` (the table D1 itself uses) so re-runs are incremental:
 *
 *   bun src/migrate.ts --local .data/paperboy.sqlite
 */

const USAGE = `PaperBoy runs on Cloudflare D1.

Apply migrations to D1:
  cf d1 migrations apply --dir migrations <database-id>

Apply migrations to a local SQLite file (development):
  bun src/migrate.ts --local <path-to-sqlite-file>
`;

function localPath(argv: string[]): string | null {
  const index = argv.indexOf("--local");
  if (index === -1) return null;
  const path = argv[index + 1];
  if (!path || !path.trim() || path.startsWith("--") || /[\u0000-\u001f\u007f]/.test(path)) {
    throw new Error("--local needs a SQLite file path.");
  }
  return resolve(path);
}

function applyIncremental(path: string, directory: string): string[] {
  const local = openLocalDatabase(path);
  try {
    local.sqlite.exec(
      "create table if not exists d1_migrations (id integer primary key autoincrement, name text unique, applied_at text not null default current_timestamp)",
    );
    const applied = new Set(
      local.sqlite
        .query<{ name: string }, []>("select name from d1_migrations")
        .all()
        .map((row) => row.name),
    );
    const pending = readdirSync(directory)
      .filter((name) => name.endsWith(".sql") && !applied.has(name))
      .sort();

    for (const name of pending) {
      const statements = readFileSync(join(directory, name), "utf8")
        .split("--> statement-breakpoint")
        .map((statement) => statement.trim())
        .filter(Boolean);
      local.sqlite.transaction(() => {
        for (const statement of statements) local.sqlite.exec(statement);
        local.sqlite.query("insert into d1_migrations (name) values (?)").run(name);
      })();
    }
    return pending;
  } finally {
    local.close();
  }
}

function main(argv: string[]): void {
  const path = localPath(argv);
  if (!path) {
    process.stdout.write(USAGE);
    return;
  }
  const applied = applyIncremental(path, resolve(process.cwd(), "migrations"));
  console.error(
    applied.length === 0
      ? "PaperBoy local database is up to date."
      : `PaperBoy applied ${applied.length} migration(s): ${applied.join(", ")}`,
  );
}

try {
  main(process.argv.slice(2));
} catch (error) {
  console.error(
    `PaperBoy database migration failed: ${error instanceof Error ? error.message : "unknown error"}`,
  );
  process.exitCode = 1;
}
