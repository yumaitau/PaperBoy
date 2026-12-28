import { afterEach, beforeEach, expect, test } from "bun:test";
import { eq, sql } from "drizzle-orm";
import { installTestDatabase, type LocalDatabase } from "../src/db/local";
import { orgs, users } from "../src/db/schema";
import { createSqliteD1Binding } from "../src/db/sqlite-d1";
import { containsInsensitive } from "../src/lib/postgres-search";
import { isPostgresErrorCode } from "../src/lib/postgres-errors";

// Every expectation here was recorded from D1 running in workerd. If one has to
// change, check it against workerd first: the local database is only useful
// while it fails wherever D1 fails.

let local: LocalDatabase;
let binding: D1Database;
beforeEach(() => {
  local = installTestDatabase();
  binding = createSqliteD1Binding(local.sqlite);
});
afterEach(() => local.close());

test("batched rows cannot carry two columns with the same name", async () => {
  const join = "select o.id, u.id, u.name from orgs o join users u on u.id = 'user-1'";
  await local.db.insert(orgs).values({ id: "org-1", name: "Org" });
  await local.db
    .insert(users)
    .values({ email: "one@example.com", id: "user-1", name: "One" });

  // Unbatched statements return arrays, so both ids survive.
  expect(await binding.prepare(join).raw()).toEqual([["org-1", "user-1", "One"]]);
  await expect(binding.batch([binding.prepare(join)])).rejects.toThrow(
    /cannot return two columns named "id"/,
  );

  const [[aliased]] = await local.db.batch([
    local.db
      .select({
        orgId: orgs.id,
        userId: sql<string>`${users.id}`.as("user_id"),
        userName: sql<string>`${users.name}`.as("user_name"),
      })
      .from(orgs)
      .innerJoin(users, eq(users.id, "user-1")),
  ]);
  expect(aliased).toEqual({ orgId: "org-1", userId: "user-1", userName: "One" });
});

test("numbers bind as REAL, booleans as 1 or 0, and NaN as null", async () => {
  const row = await binding
    .prepare("select typeof(?) as whole, 7 / ? as divided, ? as flag, ? as missing")
    .bind(5, 2, true, Number.NaN)
    .first();
  expect(row).toEqual({ divided: 3.5, flag: 1, missing: null, whole: "real" });
});

test("a question mark inside a literal or comment is not a placeholder", async () => {
  const row = await binding
    .prepare("select '?' as mark, /* ? */ ? as value -- ?")
    .bind(4)
    .first();
  expect(row).toEqual({ mark: "?", value: 4 });
});

test("unsupported parameter types are rejected instead of coerced", () => {
  const statement = binding.prepare("select ? as value");
  for (const value of [undefined, 5n, new Date(0), ["a"], { a: 1 }]) {
    expect(() => statement.bind(value)).toThrow(/^D1_TYPE_ERROR: Type '/);
  }
});

test("D1 size limits apply to application queries but not to bulk fixtures", async () => {
  const unlimited = createSqliteD1Binding(local.sqlite, { enforceLimits: false });
  const cases: [string, unknown[], RegExp][] = [
    [`select ${Array(101).fill("?").join(", ")}`, Array(101).fill("a"), /at most 100 bound/],
    ["select 'a' like ? as v", [`%${"x".repeat(49)}%`], /pattern too complex/],
    [Array(6).fill("select 1").join(" union all "), [], /too many terms in compound/],
    [`select '${"x".repeat(100_000)}' as v`, [], /statement too long/],
    // Documented, not recorded: D1 in workerd stores these.
    ["select ? as v", ["é".repeat(1_000_001)], /string or blob too big/],
    ["select ? as v, ? as w", ["x".repeat(1_500_000), "y".repeat(600_000)], /string or blob too big/],
  ];
  for (const [source, params, message] of cases) {
    await expect(binding.prepare(source).bind(...params).run()).rejects.toThrow(message);
    await unlimited.prepare(source).bind(...params).raw();
  }
  await binding.prepare("select 'a' like ? as v").bind(`%${"x".repeat(48)}%`).run();
  await expect(binding.prepare("begin").run()).rejects.toThrow(/transaction control/);
});

test("constraint errors use D1's message format and still classify", async () => {
  const insert = "insert into orgs (id, name, created_at) values ('dup', 'Org', 0)";
  await binding.prepare(insert).run();
  const failure = await binding.batch([binding.prepare(insert)]).catch((error) => error);
  expect(failure.message).toBe(
    "D1_ERROR: UNIQUE constraint failed: orgs.id: SQLITE_CONSTRAINT (extended: SQLITE_CONSTRAINT_PRIMARYKEY)",
  );
  expect(isPostgresErrorCode(failure, "23505")).toBe(true);
  expect(isPostgresErrorCode(failure, "23503")).toBe(false);
});

test("a failed batch rolls back and a successful one reports its changes", async () => {
  const insert = (id: string) =>
    binding.prepare("insert into orgs (id, name, created_at) values (?, 'Org', 0)").bind(id);
  await expect(binding.batch([insert("a"), insert("a")])).rejects.toThrow(/UNIQUE/);
  expect(await local.db.select().from(orgs)).toHaveLength(0);

  const results = await binding.batch([insert("a"), insert("b"), binding.prepare("select 1 as one")]);
  expect(results.map((result) => result.meta.changes)).toEqual([1, 1, 0]);
});

test("containsInsensitive finds long, accented, and wildcard-like terms", async () => {
  const email = "accounts-receivable.notifications@billing.example-company.com.au";
  expect(email.length).toBeGreaterThan(50);
  await local.db.insert(orgs).values([
    { id: "long", name: email },
    { id: "accent", name: "Élan Vital" },
    { id: "percent", name: "100% Mail_Co" },
  ]);
  const search = async (term: string) =>
    (
      await local.db
        .select({ id: orgs.id })
        .from(orgs)
        .where(containsInsensitive(orgs.name, term))
    ).map((row) => row.id);

  expect(await search(email.toUpperCase())).toEqual(["long"]);
  expect(await search("Élan VITAL")).toEqual(["accent"]);
  expect(await search("%")).toEqual(["percent"]);
  expect(await search("l_c")).toEqual(["percent"]);
  expect(await search("nothing")).toEqual([]);
});
