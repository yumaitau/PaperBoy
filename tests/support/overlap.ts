import type { Database as SqliteDatabase } from "bun:sqlite";
import { createSqliteD1Binding } from "../../src/db/sqlite-d1";
import { runWithExecutionContext } from "../../src/lib/job-queue";

/** The context of a request whose background work nothing waits for. */
const context = { waitUntil() {} } as unknown as Parameters<typeof runWithExecutionContext>[0];

type Statement = {
  all(): Promise<unknown>;
  bind(...values: unknown[]): Statement;
  raw(options?: unknown): Promise<unknown>;
  run(): Promise<unknown>;
};
const hook = { at: 0, calls: 0, inside: false, run: async () => {}, watching: false };

/** D1 that runs a step of somebody else before one of its calls. */
export function watchedBinding(sqlite: SqliteDatabase) {
  const binding = createSqliteD1Binding(sqlite) as unknown as {
    batch(statements: Statement[]): Promise<unknown>;
    prepare(sql: string): Statement;
  };
  const inner = new WeakMap<Statement, Statement>();
  const call = async (run: () => Promise<unknown>) => {
    if (hook.watching && !hook.inside) {
      hook.calls += 1;
      if (hook.calls === hook.at) {
        hook.inside = true;
        await hook.run();
        hook.inside = false;
      }
    }
    return run();
  };
  const wrap = (statement: Statement): Statement => {
    const wrapped: Statement = {
      all: () => call(() => statement.all()),
      bind: (...values) => wrap(statement.bind(...values)),
      raw: (options) => call(() => statement.raw(options)),
      run: () => call(() => statement.run()),
    };
    inner.set(wrapped, statement);
    return wrapped;
  };
  return {
    batch: (statements: Statement[]) =>
      call(() => binding.batch(statements.map((entry) => inner.get(entry)!))),
    prepare: (sql: string) => wrap(binding.prepare(sql)),
  };
}

/** Null, or the code or the text of what went wrong. */
type Outcome = string | null;

/** Each step is a request of its own, whose background work only it waits for. */
const outcome = (step: () => Promise<unknown>): Promise<Outcome> =>
  runWithExecutionContext(context, step).then(
    () => null,
    (error: Error & { code?: string }) =>
      error.code ?? `${error.name}: ${error.message.slice(0, 200)}`,
  );

/** Run `second` before call number `at` of `first`; undefined if it has fewer. */
export async function runOverlapping(
  first: () => Promise<unknown>,
  second: () => Promise<unknown>,
  at: number,
): Promise<{ calls: number; first: Outcome; second: Outcome | undefined }> {
  let inner: Outcome | undefined;
  Object.assign(hook, {
    at,
    calls: 0,
    inside: false,
    run: async () => {
      inner = await outcome(second);
    },
    watching: true,
  });
  const outer = await outcome(first);
  hook.watching = false;
  return { calls: hook.calls, first: outer, second: inner };
}

/**
 * Try pairs of steps and return the problems. Each pair is tried at one call,
 * which PAPERBOY_HISTORY_SEED changes. With PAPERBOY_OVERLAPS=all it is tried at
 * every call, which takes about half a minute.
 */
export async function everyOverlap(
  names: string[],
  wanted: (first: string, second: string) => boolean,
  run: (first: string, second: string, at: number) => Promise<{
    calls: number;
    done: Record<string, Outcome>;
    problems: string[];
    ran: boolean;
  }>,
): Promise<string[]> {
  const everyCall = process.env.PAPERBOY_OVERLAPS === "all";
  let seed = Number(process.env.PAPERBOY_HISTORY_SEED ?? 20_261_227);
  const found = new Map<string, string>();
  let overlaps = 0;
  for (const first of names) {
    let calls = 1;
    for (const second of names) {
      if (!wanted(first, second)) continue;
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
      for (let at = everyCall ? 1 : 1 + (seed % calls); ; at += 1) {
        const result = await run(first, second, at);
        calls = result.calls;
        if (!result.ran) break;
        overlaps += 1;
        // Being refused is fine. Anything without a code is a server error.
        const faults = Object.entries(result.done)
          .filter(([, error]) => error && !/^[A-Z_]+$/.test(error))
          .map(([step, error]) => `${step} failed with ${error}`);
        for (const problem of [...faults, ...result.problems]) {
          const key = `${problem} [${second} inside ${first}]`;
          if (!found.has(key)) found.set(key, `${key} at call ${at}: ${JSON.stringify(result.done)}`);
        }
        if (!everyCall) break;
      }
    }
  }
  if (everyCall) console.log(`${overlaps} overlaps`);
  return [...found.values()];
}
