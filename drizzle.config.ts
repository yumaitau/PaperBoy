import { defineConfig } from "drizzle-kit";

// D1 (SQLite) migrations. Generate with `bun run db:generate`; apply with
// `cf d1 migrations apply --dir migrations <database-id>`.
export default defineConfig({
  dialect: "sqlite",
  schema: "./src/db/schema.ts",
  out: "./migrations",
  strict: true,
  verbose: true,
});
