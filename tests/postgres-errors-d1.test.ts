import { afterEach, beforeEach, expect, test } from "bun:test";
import { installTestDatabase, type LocalDatabase } from "../src/db/local";
import { domains, orgMembers, orgs } from "../src/db/schema";
import { isPostgresErrorCode } from "../src/lib/postgres-errors";

let local: LocalDatabase;
beforeEach(() => {
  local = installTestDatabase();
});
afterEach(() => local.close());

test("PostgreSQL-style error objects are still recognised", () => {
  expect(isPostgresErrorCode({ code: "23505" }, "23505")).toBe(true);
  expect(isPostgresErrorCode({ cause: { code: "ERR_POSTGRES_SERVER_ERROR", errno: "23505" } }, "23505")).toBe(true);
  expect(isPostgresErrorCode({ errno: "23503" }, "23505")).toBe(false);
});

test("D1/SQLite constraint failures map to the SQLSTATE codes callers check", async () => {
  const { db } = local;
  const [org] = await db.insert(orgs).values({ name: "Errors" }).returning();
  await db.insert(domains).values({ name: "dup.example.com", orgId: org.id });

  // Drizzle wraps the driver error; the classifier follows `cause`.
  const unique = await db.insert(domains).values({ name: "dup.example.com", orgId: org.id }).catch((error) => error);
  expect(isPostgresErrorCode(unique, "23505")).toBe(true);
  expect(isPostgresErrorCode(unique, "23503")).toBe(false);

  const foreignKey = await db.insert(orgMembers)
    .values({ orgId: crypto.randomUUID(), userId: "missing" })
    .catch((error) => error);
  expect(isPostgresErrorCode(foreignKey, "23503")).toBe(true);

  const check = await db.insert(orgMembers)
    .values({ orgId: org.id, role: "superuser", userId: "missing" })
    .catch((error) => error);
  expect(isPostgresErrorCode(check, "23514")).toBe(true);

  // D1 reports the same failures as message text on its own error type.
  expect(isPostgresErrorCode(new Error("D1_ERROR: UNIQUE constraint failed: domains.org_id, domains.name: SQLITE_CONSTRAINT"), "23505")).toBe(true);
  // Prototype property names must not be treated as SQLite fallback patterns.
  expect(isPostgresErrorCode(new Error("toString"), "toString")).toBe(false);
  expect(isPostgresErrorCode(new Error("constructor"), "constructor")).toBe(false);
});
