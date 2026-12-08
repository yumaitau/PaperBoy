# Porting PaperBoy modules from PostgreSQL to Cloudflare D1

PaperBoy now runs on Cloudflare Workers with D1 (SQLite). This guide is the
contract for porting the remaining modules. Reference implementations:
`src/lib/postgres-worker-store.ts` (claim, markSent), `src/lib/message-events.ts`
(`messageEventStatements`, `insertMessageEvent`), `src/lib/job-queue.ts`, and
`tests/d1-core.test.ts`.

## Hard rules

1. **No `db.transaction(...)`.** D1 rejects BEGIN/COMMIT/SAVEPOINT. The local test
   database (`src/db/local.ts`) rejects them too, so a leftover transaction fails
   loudly in tests.
2. **Atomic multi-statement writes use `db.batch([...])`.** A batch commits all or
   nothing. Reads happen before the batch; correctness under concurrency comes
   from **guarded writes**: put the invariant in the `WHERE` of the
   UPDATE/DELETE (for example `status = 'queued'`, `attempt_count = :n`, `worker_id = :w`)
   and check `.returning()` row counts afterwards.
3. **No `.for("update")` / `.for("share")`.** Drop the lock. Wherever the lock
   protected a read-then-write, move the condition into the write's WHERE, or use
   `INSERT ... SELECT ... WHERE <condition>`, or `ON CONFLICT` with `setWhere`.
   D1 runs statements serially, so a single conditional statement is race-free.
4. **Authorization reads** (membership and role checks that were `for share`) just
   become plain reads before the batch. A membership revoked mid-request is an
   acceptable race (same as any web app without row locks).
5. **Statements that need an ID produced earlier in the same batch:** generate the
   UUID in JS (`crypto.randomUUID()`) and pass it explicitly. Never depend on a
   `RETURNING` value inside the same batch.
6. **Helpers that took a `tx` parameter** become builders that return statements
   (like `messageEventStatements`), or plain functions that use `db` directly
   when atomicity with the caller is not required. Delete the
   `type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0]` aliases.
7. **Keep public behaviour identical.** API responses, error codes and status
   transitions must not change. The REST contract is used by RangerOS and others.

## SQL dialect replacements

| PostgreSQL | D1 / SQLite |
|---|---|
| `col ilike pattern escape '\\'` | `containsInsensitive(col, term)` from `@/lib/postgres-search` |
| `now()` / `transaction_timestamp()` | pass `new Date()` from JS |
| `now() - (n * interval '1 second')` | `new Date(Date.now() - n * 1000)` as a bound parameter |
| `jsonb_build_array(x)` equality | `json_array(x)` compared with `json(col)` |
| `col @> jsonb_build_array(jsonb_build_object(...))` | `exists (select 1 from json_each(col) where json_extract(value,'$.name') = ? and json_extract(value,'$.value') = ?)` |
| `col::text` | `col` (JSON is already stored as TEXT) |
| `count(*) filter (where c)` | `sum(case when c then 1 else 0 end)` |
| `::int` | `cast(x as integer)` |
| `date_trunc(unit, ts at time zone tz)` | compute buckets in JS, or `strftime` on `ts/1000` (`'unixepoch'`) with the offset applied in JS |
| `asc nulls first` | SQLite sorts NULLs first ascending by default; `nulls first` is accepted |
| row-value comparison `(a, b) < (x, y)` | supported in SQLite; bind timestamps as epoch milliseconds, not ISO strings |
| `db.execute(sql)` | `db.all(sql)` (rows) or `db.run(sql)` |

**Timestamps** are stored as integer epoch milliseconds (`mode: "timestamp_ms"`).
Raw SQL comparing a timestamp column must bind `date.getTime()`, never
`toISOString()`.

**JSON columns** (`text(..., { mode: "json" })`) round-trip automatically
through Drizzle. In raw SQL they are TEXT holding JSON.

**Unique violations:** `isPostgresErrorCode(error, "23505")` already recognises
SQLite `UNIQUE constraint failed`.

## Testing

Use `installTestDatabase()` from `src/db/local.ts` in `bun:test` files. It
gives a fresh migrated in-memory database per call. Port the old
`tests/*-postgres.test.mjs` for your modules to `tests/<name>-d1.test.ts`. Keep
their assertions and drop the `PAPERBOY_TEST_DATABASE_URL` skip.
