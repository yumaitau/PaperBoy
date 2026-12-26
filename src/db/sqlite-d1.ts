import type { Database as SqliteDatabase } from "bun:sqlite";

/**
 * A Cloudflare D1 binding backed by bun:sqlite, for local scripts and tests.
 *
 * It exists so the local database runs through the same drizzle D1 driver and
 * the same batching code as production. bun:sqlite is more permissive than D1,
 * and each difference below has the same shape: the query passes locally and
 * fails, or silently returns the wrong row, on D1. The behaviour here was
 * recorded from D1 in workerd; `tests/sqlite-d1.test.ts` pins it.
 */

/** Bound parameters per query. */
export const D1_MAX_BOUND_PARAMETERS = 100;
/** Bytes in one SQL statement. */
export const D1_MAX_STATEMENT_BYTES = 100_000;
/** Bytes in a LIKE or GLOB pattern. */
export const D1_MAX_LIKE_PATTERN_BYTES = 50;
/** SELECTs joined by UNION, INTERSECT, or EXCEPT. */
export const D1_MAX_COMPOUND_SELECT_TERMS = 5;
/** Bytes in one string, BLOB, or table row. Documented; D1 in workerd does not enforce it. */
export const D1_MAX_ROW_BYTES = 2_000_000;

const TRANSACTION_CONTROL = /^\s*(begin|commit|rollback|savepoint|release)\b/i;
const COMPOUND_OPERATOR = /\b(union|intersect|except)\b/gi;
const LIKE_OPERATOR = /\b(like|glob)\s*$/i;

const encoder = new TextEncoder();
const byteLength = (value: string) => encoder.encode(value).length;

function d1Error(message: string, options?: ErrorOptions): Error {
  return new Error(`D1_ERROR: ${message}`, options);
}

/** D1 reports the primary code, then the extended one; bun reports only the latter. */
function toD1Error(error: unknown): Error {
  const message = error instanceof Error ? error.message : String(error);
  const code =
    error instanceof Error && "code" in error && typeof error.code === "string"
      ? error.code
      : "SQLITE_ERROR";
  const detail = code.startsWith("SQLITE_CONSTRAINT_")
    ? `${message}: SQLITE_CONSTRAINT (extended: ${code})`
    : `${message}: ${code}`;
  return d1Error(detail, { cause: new Error(detail) });
}

/** Split SQL at its `?` placeholders, ignoring any inside literals or comments. */
function splitPlaceholders(sql: string): string[] {
  const parts: string[] = [];
  let start = 0;
  let index = 0;
  while (index < sql.length) {
    const char = sql[index];
    if (char === "'" || char === '"' || char === "`") {
      const end = sql.indexOf(char, index + 1);
      index = end === -1 ? sql.length : end + 1;
    } else if (sql.startsWith("--", index)) {
      const end = sql.indexOf("\n", index);
      index = end === -1 ? sql.length : end + 1;
    } else if (sql.startsWith("/*", index)) {
      const end = sql.indexOf("*/", index + 2);
      index = end === -1 ? sql.length : end + 2;
    } else {
      if (char === "?") {
        parts.push(sql.slice(start, index));
        start = index + 1;
      }
      index += 1;
    }
  }
  parts.push(sql.slice(start));
  return parts;
}

function toD1Value(value: unknown): string | number | Uint8Array | null {
  if (value === null || typeof value === "string") return value;
  if (typeof value === "number") return Number.isNaN(value) ? null : value;
  if (typeof value === "boolean") return value ? 1 : 0;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  const detail = `Type '${typeof value}' not supported for value '${String(value)}'`;
  throw new Error(`D1_TYPE_ERROR: ${detail}`, { cause: new Error(detail) });
}

type Row = Record<string, unknown>;

function toD1Row(row: Row): Row {
  for (const [key, value] of Object.entries(row)) {
    if (value instanceof Uint8Array) row[key] = Array.from(value);
  }
  return row;
}

type Connection = {
  enforceLimits: boolean;
  sqlite: SqliteDatabase;
  totalChanges: () => number;
};

class SqliteD1Statement {
  constructor(
    private readonly connection: Connection,
    private readonly sql: string,
    private readonly params: (string | number | Uint8Array | null)[] = [],
  ) {}

  bind(...values: unknown[]): SqliteD1Statement {
    return new SqliteD1Statement(this.connection, this.sql, values.map(toD1Value));
  }

  private prepare() {
    if (TRANSACTION_CONTROL.test(this.sql)) {
      throw d1Error(
        "D1 does not support SQL transaction control statements; use db.batch().",
      );
    }
    const parts = splitPlaceholders(this.sql);
    if (this.connection.enforceLimits) this.assertWithinLimits(parts);

    // D1 binds every JavaScript number as REAL, so `column / ?` is not integer
    // division and `? || ''` renders "5.0". bun binds integers as INTEGER. The
    // added 0.0 makes the value REAL without giving it a column affinity.
    const source = parts.reduce(
      (sql, part, index) =>
        `${sql}${typeof this.params[index - 1] === "number" ? "(?+0.0)" : "?"}${part}`,
    );
    return this.connection.sqlite.query(source);
  }

  private assertWithinLimits(parts: string[]): void {
    if (this.params.length > D1_MAX_BOUND_PARAMETERS) {
      throw d1Error(
        `D1 allows at most ${D1_MAX_BOUND_PARAMETERS} bound parameters per query (got ${this.params.length}).`,
      );
    }
    if (byteLength(this.sql) > D1_MAX_STATEMENT_BYTES) {
      throw d1Error("statement too long: SQLITE_TOOBIG");
    }
    this.params.forEach((value, index) => {
      if (
        typeof value === "string" &&
        LIKE_OPERATOR.test(parts[index]) &&
        byteLength(value) > D1_MAX_LIKE_PATTERN_BYTES
      ) {
        throw d1Error("LIKE or GLOB pattern too complex: SQLITE_ERROR");
      }
    });
    // The values of a statement stand in for the row they are written to. Bulk
    // writes pass many small rows as one string, itself held to this limit.
    const bytes = this.params.reduce<number>(
      (total, value) =>
        total + (typeof value === "string" ? byteLength(value) : value instanceof Uint8Array ? value.length : 0),
      0,
    );
    if (bytes > D1_MAX_ROW_BYTES) throw d1Error("string or blob too big: SQLITE_TOOBIG");
    const operators = this.sql.match(COMPOUND_OPERATOR)?.length ?? 0;
    if (operators >= D1_MAX_COMPOUND_SELECT_TERMS) {
      throw d1Error("too many terms in compound SELECT: SQLITE_ERROR");
    }
  }

  /** Synchronous so a batch can run inside one bun:sqlite transaction. */
  execute(batched = false): { meta: Row; results: Row[]; success: true } {
    const statement = this.prepare();
    if (batched) {
      // D1 returns batched rows as objects and drizzle rebuilds each row from
      // the object's keys. Two columns called "id" collapse into one, shifting
      // every later field. Production returns garbage; fail loudly here.
      const names = statement.columnNames;
      const duplicate = names.find((name, index) => names.indexOf(name) !== index);
      if (duplicate !== undefined) {
        throw d1Error(
          `batch() cannot return two columns named "${duplicate}"; alias one of them: ${this.sql}`,
        );
      }
    }
    const before = this.connection.totalChanges();
    const results = (statement.all(...this.params) as Row[]).map(toD1Row);
    return {
      meta: { changes: this.connection.totalChanges() - before, duration: 0 },
      results,
      success: true,
    };
  }

  async all() {
    try {
      return this.execute();
    } catch (error) {
      throw normalizeError(error);
    }
  }

  async run() {
    return this.all();
  }

  async first(column?: string) {
    const [row] = (await this.all()).results;
    if (!row) return null;
    return column === undefined ? row : (row[column] ?? null);
  }

  async raw() {
    try {
      return (this.prepare().values(...this.params) as unknown[][]).map((row) =>
        row.map((value) => (value instanceof Uint8Array ? Array.from(value) : value)),
      );
    } catch (error) {
      throw normalizeError(error);
    }
  }
}

function normalizeError(error: unknown): Error {
  return error instanceof Error && error.message.startsWith("D1_")
    ? error
    : toD1Error(error);
}

/**
 * Wrap a bun:sqlite database as a D1 binding. `enforceLimits: false` lifts the
 * size limits only, for bulk test fixtures.
 */
export function createSqliteD1Binding(
  sqlite: SqliteDatabase,
  { enforceLimits = true }: { enforceLimits?: boolean } = {},
): D1Database {
  const counter = sqlite.prepare("select total_changes() as total");
  const connection: Connection = {
    enforceLimits,
    sqlite,
    totalChanges: () => (counter.get() as { total: number }).total,
  };
  const binding = {
    async batch(statements: SqliteD1Statement[]) {
      try {
        return sqlite.transaction(() =>
          statements.map((statement) => statement.execute(true)),
        )();
      } catch (error) {
        throw normalizeError(error);
      }
    },
    prepare: (sql: string) => new SqliteD1Statement(connection, sql),
  };
  return binding as unknown as D1Database;
}
