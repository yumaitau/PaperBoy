import "./support/d1-test-env";
import { afterEach, beforeEach, expect, setSystemTime, spyOn, test } from "bun:test";
import type { SQL } from "drizzle-orm";
import { setDatabase, type Database } from "../src/db";
import { installTestDatabase, type LocalDatabase } from "../src/db/local";
import { databaseBytes, databaseNearlyFull } from "../src/lib/database-size";
import { reconcile } from "../worker/jobs";

let local: LocalDatabase;
beforeEach(() => {
  local = installTestDatabase();
});
afterEach(() => {
  setSystemTime();
  local.close();
});

/** Have the database report a size, as D1 does with every answer. */
function reportSize(bytes: number): void {
  setDatabase(
    new Proxy(local.db, {
      get(target, property, receiver) {
        const value = Reflect.get(target, property, receiver);
        if (typeof value !== "function") return value;
        if (property !== "run") return value.bind(target);
        return async (query: SQL) => {
          await target.run(query);
          return { meta: { size_after: bytes } };
        };
      },
    }) as Database,
  );
}

test("a database is a concern from 80% of what D1 allows", () => {
  expect([null, 0, 7_999_999_999].map(databaseNearlyFull)).toEqual([null, null, null]);
  expect([8_000_000_000, 9_990_000_000, 10_500_000_000].map(databaseNearlyFull)).toEqual([80, 99, 100]);
});

test("a filling database is logged once an hour, and an unknown size is not", async () => {
  const logged = spyOn(console, "error").mockImplementation(() => undefined);
  const warnings = () => logged.mock.calls.filter(([text]) => /database is/.test(String(text)));
  try {
    setSystemTime(new Date("2030-01-01T09:00:20Z"));
    expect(await databaseBytes()).toBeNull();
    await reconcile();
    reportSize(5_000_000_000);
    await reconcile();
    expect(warnings()).toEqual([]);

    reportSize(9_100_000_000);
    await reconcile();
    setSystemTime(new Date("2030-01-01T09:01:20Z"));
    await reconcile();
    expect(warnings()).toHaveLength(1);
    expect(String(warnings()[0]![0])).toContain("91% full");
  } finally {
    logged.mockRestore();
  }
});
