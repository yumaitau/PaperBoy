import { expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import { getDatabase, bindWorkerEnv, setDatabase } from "../src/db";
import { openLocalDatabase, applyLocalMigrations } from "../src/db/local";
import { orgs } from "../src/db/schema";

/**
 * Minimal D1Database shim over bun:sqlite with D1's prepare/bind/batch shape.
 * Regression for drizzle's D1 batch crashing on raw `db.run(sql...)` items
 * (no `.stmt`), which broke POST /api/v1/emails on Workers.
 */
function fakeD1(sqlite: import("bun:sqlite").Database): D1Database {
  const prepare = (query: string) => {
    let bound: unknown[] = [];
    const statement = {
      bind: (...params: unknown[]) => { bound = params; return statement; },
      all: async () => ({ results: sqlite.query(query).all(...(bound as never[])), success: true, meta: {} }),
      raw: async () => sqlite.query(query).values(...(bound as never[])),
      run: async () => { sqlite.query(query).run(...(bound as never[])); return { results: [], success: true, meta: {} }; },
      first: async () => sqlite.query(query).get(...(bound as never[])),
      __run: () => sqlite.query(query).all(...(bound as never[])),
    };
    return statement;
  };
  return {
    prepare,
    batch: async (statements: { __run: () => unknown[] }[]) =>
      sqlite.transaction(() => statements.map((s) => ({ results: s.__run(), success: true, meta: {} })))(),
  } as unknown as D1Database;
}

test("D1 batch accepts raw parameterised statements alongside builder queries", async () => {
  setDatabase(null);
  const local = openLocalDatabase();
  applyLocalMigrations(local.sqlite);
  bindWorkerEnv({ DB: fakeD1(local.sqlite) });
  const db = getDatabase();
  const id = crypto.randomUUID();
  const [inserted, raw] = await db.batch([
    db.insert(orgs).values({ id, name: "Batch org", outboundProvider: "cloudflare-email" }).returning({ id: orgs.id }),
    db.run(sql`update orgs set name = ${"Renamed"} where id = ${id}`),
  ]);
  expect(inserted).toEqual([{ id }]);
  expect(raw).toBeDefined();
  const [row] = await db.select({ name: orgs.name }).from(orgs);
  expect(row.name).toBe("Renamed");
  bindWorkerEnv({});
  local.close();
});
