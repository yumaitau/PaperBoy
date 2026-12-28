import type { Database as SqliteDatabase } from "bun:sqlite";
import { createSqliteD1Binding } from "../../src/db/sqlite-d1";

export type Fault = {
  /** Which D1 call fails, counting from 1. */
  call: number;
  /** Whether the write is lost, or commits and only its answer is lost. */
  when: "before" | "after";
};

type Statement = {
  all(): Promise<unknown>;
  bind(...values: unknown[]): Statement;
  raw(options?: unknown): Promise<unknown>;
  run(): Promise<unknown>;
};

/** D1 that loses its connection at these calls, once `state.armed` is set. */
export function faultyBinding(sqlite: SqliteDatabase, faults: Fault[]) {
  const binding = createSqliteD1Binding(sqlite) as unknown as {
    batch(statements: Statement[]): Promise<unknown>;
    prepare(sql: string): Statement;
  };
  const inner = new WeakMap<Statement, Statement>();
  const state = { armed: false, calls: 0 };

  async function call(run: () => Promise<unknown>) {
    if (!state.armed) return run();
    state.calls += 1;
    const fault = faults.find((entry) => entry.call === state.calls);
    if (fault?.when === "before") {
      throw new Error("D1_ERROR: Network connection lost.");
    }
    const result = await run();
    if (fault) throw new Error("D1_ERROR: Network connection lost.");
    return result;
  }
  function wrap(statement: Statement): Statement {
    const wrapped: Statement = {
      all: () => call(() => statement.all()),
      bind: (...values) => wrap(statement.bind(...values)),
      raw: (options) => call(() => statement.raw(options)),
      run: () => call(() => statement.run()),
    };
    inner.set(wrapped, statement);
    return wrapped;
  }
  return {
    d1: {
      batch: (statements: Statement[]) =>
        call(() => binding.batch(statements.map((entry) => inner.get(entry)!))),
      prepare: (sql: string) => wrap(binding.prepare(sql)),
    },
    state,
  };
}
