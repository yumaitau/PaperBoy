import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { installTestDatabase, type LocalDatabase } from "../src/db/local";
import { authRateLimits } from "../src/db/schema";
import {
  consumeAuthRateLimit,
  deleteExpiredAuthRateLimits,
} from "../src/lib/auth-rate-limits";

const rule = { max: 3, window: 10 };
const start = Date.UTC(2030, 0, 1);

let local: LocalDatabase;
beforeEach(() => {
  local = installTestDatabase();
});
afterEach(() => local.close());

const attempt = (key: string, now = start) => consumeAuthRateLimit(key, rule, now);

test("each client gets its own allowance, which returns when the window ends", async () => {
  const allowed = [];
  for (let i = 0; i < 5; i += 1) {
    allowed.push((await attempt("203.0.113.9|/sign-in/email", start + i)).allowed);
  }
  expect(allowed).toEqual([true, true, true, false, false]);
  expect((await attempt("203.0.113.10|/sign-in/email")).allowed).toBe(true);
  expect((await attempt("203.0.113.9|/sign-up/email")).allowed).toBe(true);

  expect((await attempt("203.0.113.9|/sign-in/email", start + 9_999)).allowed).toBe(false);
  expect(await attempt("203.0.113.9|/sign-in/email", start + 10_000)).toEqual({
    allowed: true,
    retryAfter: null,
  });
});

test("concurrent guesses cannot exceed the limit", async () => {
  const results = await Promise.all(
    Array.from({ length: 20 }, () => attempt("203.0.113.9|/sign-in/email")),
  );
  expect(results.filter(({ allowed }) => allowed)).toHaveLength(3);
  expect(results.find(({ allowed }) => !allowed)?.retryAfter).toBe(10);
});

test("a blocked client writes nothing, and no address is stored", async () => {
  for (let i = 0; i < 6; i += 1) await attempt("203.0.113.9|/sign-in/email");
  const rows = await local.db.select().from(authRateLimits);
  expect(rows).toHaveLength(1);
  expect(rows[0].count).toBe(3);
  expect(rows[0].key).toMatch(/^[0-9a-f]{64}$/);
});

test("finished windows are deleted and active ones kept", async () => {
  await attempt("old", start);
  await attempt("active", start + 5_000);
  await deleteExpiredAuthRateLimits(start + 10_000);
  expect(await local.db.select().from(authRateLimits)).toHaveLength(1);
});

test("throttling continues in memory while the table is missing", async () => {
  const logged = spyOn(console, "error").mockImplementation(() => {});
  local.sqlite.exec("drop table auth_rate_limits");
  const allowed = [];
  for (let i = 0; i < 5; i += 1) allowed.push((await attempt("before-migration")).allowed);
  expect(allowed).toEqual([true, true, true, false, false]);
  expect((await attempt("before-migration", start + 10_000)).allowed).toBe(true);
  expect(logged).toHaveBeenCalled();
  logged.mockRestore();
});
