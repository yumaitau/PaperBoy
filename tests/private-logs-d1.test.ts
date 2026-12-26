import "./support/d1-test-env";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { inspect } from "node:util";
import { eq } from "drizzle-orm";
import type { LocalDatabase } from "../src/db/local";
import { sessions, users } from "../src/db/schema";
import { keepLogsPrivate, privateError } from "../src/lib/private-logs";
import { installD1TestDatabase } from "./d1-test-helpers";

const TOKEN = "a-live-session-token";
let local: LocalDatabase;
let lines: string[];
let logs: Console;
beforeEach(() => {
  local = installD1TestDatabase();
  lines = [];
  // What a console does with what it is given: errors with all their properties.
  const write = (...values: unknown[]) =>
    void lines.push(values.map((value) => (typeof value === "string" ? value : inspect(value))).join(" "));
  logs = { debug: write, error: write, info: write, log: write, warn: write } as unknown as Console;
});
afterEach(() => local.close());

/** The error that the driver really makes, for a query with this value in it. */
async function failedQuery(value: string): Promise<Error> {
  local.sqlite.exec("alter table sessions rename to gone");
  const error = await local.db.select().from(sessions).where(eq(sessions.token, value)).catch((failed) => failed);
  local.sqlite.exec("alter table gone rename to sessions");
  return error as Error;
}

test("the driver's error has the values of the query in it", async () => {
  // If this ever stops being so, the rest here has nothing left to do.
  logs.error(await failedQuery(TOKEN));
  expect(lines.join()).toContain(TOKEN);
});

test("no way of logging a failed query gives its values away", async () => {
  keepLogsPrivate(logs);
  const nasty = `${TOKEN}\n    at ${TOKEN} (x.js:1:1)\n${TOKEN}\nparams: ${TOKEN}`;
  const likeStack = `x\n    at ${TOKEN} (file.js:1:1)\n    at ${TOKEN} (file.js:2:2)`;
  for (const value of [TOKEN, nasty, likeStack]) {
    const error = await failedQuery(value);
    logs.error(error);
    logs.error("Server render error:", error);
    logs.warn(String(error), error.message, error.stack);
    logs.log({ context: { error } }, [error]);
    logs.info(new Error("Wrapped", { cause: error }));
    logs.debug(privateError(error));
    let wrapped = error;
    for (let depth = 0; depth < 9; depth += 1) wrapped = new Error(`Wrapped ${depth}`, { cause: wrapped });
    logs.error(wrapped, { a: { b: { c: { d: { e: error } } } } });
  }
  expect(lines).toHaveLength(21);
  expect(lines.join("\n")).not.toContain(TOKEN);
  // It still says what failed, why, and where.
  for (const said of ["Failed query: select", 'from "sessions"', "no such table: sessions", "private-logs-d1.test.ts"]) {
    expect(lines[0]).toContain(said);
  }
});

test("everything else is logged as it was, and only once", () => {
  keepLogsPrivate(logs);
  keepLogsPrivate(logs);
  const when = new Date(0);
  logs.error("PaperBoy message job failed; retrying.", 3, null, undefined, { ok: true }, when);
  logs.error(new TypeError("Not a function"));
  expect(lines[0]).toBe(
    `PaperBoy message job failed; retrying. 3 null undefined { ok: true } ${inspect(when)}`,
  );
  expect(lines[1]).toStartWith("TypeError: Not a function\n    at ");
  expect(lines).toHaveLength(2);
});

test("what a handler throws is reported without them too", async () => {
  const reported = privateError(await failedQuery(TOKEN)) as Error;
  expect(inspect(reported)).not.toContain(TOKEN);
  expect(reported.message).toContain("Failed query");
  expect(privateError("text")).toBe("text");
  await local.db.select().from(users);
});
