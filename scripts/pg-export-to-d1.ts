/**
 * Convert a PaperBoy PostgreSQL JSON-lines export into D1-ready SQL.
 *
 * Input:  a directory with one `<table>.jsonl` per table, each line produced by
 *         `copy (select row_to_json(x) from "<table>" x) to stdout`.
 * Output: one SQL file of INSERT statements in foreign-key order, values typed
 *         from the Drizzle sqlite schema:
 *           timestamps -> epoch milliseconds, booleans -> 0/1,
 *           json/jsonb and text[] -> JSON text, everything else verbatim.
 *
 * Usage:  bun scripts/pg-export-to-d1.ts <export-dir> <out.sql> [--verify]
 *   --verify also loads the SQL into a fresh migrated local database and
 *   compares row counts with the export.
 */
import { chmodSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { getTableColumns, getTableName, is } from "drizzle-orm";
import { SQLiteTable } from "drizzle-orm/sqlite-core";
import * as schema from "../src/db/schema";

/** Short-lived operational state that never existed in PostgreSQL. */
const D1_ONLY = new Set(["auth_rate_limits", "job_heartbeats"]);

// Parents before children (foreign keys are enforced during import).
const ORDER = [
  "orgs", "users", "two_factors", "passkeys", "org_members", "org_invites",
  "sessions", "accounts", "verifications", "api_keys", "api_key_audit_events",
  "send_rate_limit_windows", "aws_ses_rate_limit_states", "aws_ses_send_reservations",
  "domains", "domain_dkim_keys", "email_templates", "email_suppressions",
  "audiences", "contacts", "segments", "topics", "contact_properties",
  "contact_segments", "contact_topics", "contact_imports", "broadcasts",
  "messages", "broadcast_recipients", "message_attachments", "events",
  "feedback_ingestions", "provider_event_ingestions", "webhook_endpoints",
  "received_emails", "received_email_attachments", "custom_events",
  "custom_event_occurrences", "automations", "automation_runs", "request_logs",
  "webhook_deliveries",
];

// Columns the source may still have because it predates a migration that
// dropped them (production ran migration 0040; 0044 dropped accounts.issuer).
const DROPPED_COLUMNS: Record<string, string[]> = {
  accounts: ["issuer"],
};

type ColumnInfo ={ name: string; kind: "timestamp" | "boolean" | "json" | "integer" | "text" };

function tableColumns(): Map<string, ColumnInfo[]> {
  const tables = new Map<string, ColumnInfo[]>();
  for (const value of Object.values(schema)) {
    if (!is(value, SQLiteTable)) continue;
    const columns = Object.values(getTableColumns(value)).map((column) => {
      const config = column as unknown as { name: string; columnType: string; mode?: string };
      const kind: ColumnInfo["kind"] =
        config.columnType === "SQLiteTimestamp" ? "timestamp"
        : config.columnType === "SQLiteBoolean" ? "boolean"
        : config.columnType === "SQLiteTextJson" ? "json"
        : config.columnType.startsWith("SQLiteInteger") ? "integer"
        : "text";
      return { kind, name: config.name };
    });
    tables.set(getTableName(value), columns);
  }
  return tables;
}

function literal(value: unknown, kind: ColumnInfo["kind"]): string {
  if (value === null || value === undefined) return "NULL";
  switch (kind) {
    case "timestamp": {
      const ms = new Date(value as string).getTime();
      if (Number.isNaN(ms)) throw new Error(`Bad timestamp: ${String(value)}`);
      return String(ms);
    }
    case "boolean":
      return value ? "1" : "0";
    case "integer": {
      const numeric = Number(value);
      if (!Number.isFinite(numeric) || !Number.isInteger(numeric)) {
        throw new Error(`Bad integer: ${String(value)}`);
      }
      return String(numeric);
    }
    case "json":
      return quote(JSON.stringify(value));
    default:
      return quote(typeof value === "string" ? value : String(value));
  }
}

/** D1 rejects SQL statements over 100 KB; stay well under it. */
const MAX_STATEMENT_BYTES = 90_000;
const INITIAL_SPLIT_COLUMN_BYTES = 1_024;
const UPDATE_CHUNK_BYTES = 60_000;

function quotedByteLength(text: string): number {
  let bytes = 2; // surrounding single quotes
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code === 0x27) {
      bytes += 2; // escaped single quote ''
    } else if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i += 1;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

/**
 * Find the largest end index > `start` (without splitting a UTF-16 surrogate pair)
 * whose SQL-quoted UTF-8 byte length fits within `maxQuotedBytes`.
 */
function nextQuotedSliceEnd(
  text: string,
  start: number,
  maxQuotedBytes: number,
): number {
  let bytes = 2; // surrounding single quotes
  let index = start;
  while (index < text.length) {
    const code = text.charCodeAt(index);
    let step = 1;
    let charBytes: number;
    if (code === 0x27) {
      charBytes = 2;
    } else if (code < 0x80) {
      charBytes = 1;
    } else if (code < 0x800) {
      charBytes = 2;
    } else if (code >= 0xd800 && code <= 0xdbff && index + 1 < text.length) {
      const next = text.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        charBytes = 4;
        step = 2;
      } else {
        charBytes = 3;
      }
    } else {
      charBytes = 3;
    }
    if (index > start && bytes + charBytes > maxQuotedBytes) {
      break;
    }
    bytes += charBytes;
    index += step;
  }
  return index;
}

const MAX_JSON_MUTATION_PAIRS = 20;

function isPlainJsonObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function appendJsonStringUpdates(
  out: string[],
  table: string,
  column: string,
  id: string,
  path: string,
  text: string,
  alreadyInitialized: boolean,
): void {
  const quotedPath = quote(path);
  let offset = 0;
  let initialized = alreadyInitialized;
  if (!initialized && text.length === 0) {
    out.push(
      `UPDATE "${table}" SET "${column}" = json_set("${column}", ${quotedPath}, '') WHERE "id" = ${quote(id)};`,
    );
    return;
  }
  while (offset < text.length) {
    const end = nextQuotedSliceEnd(text, offset, UPDATE_CHUNK_BYTES);
    const chunk = text.slice(offset, end);
    if (!initialized) {
      out.push(
        `UPDATE "${table}" SET "${column}" = json_set("${column}", ${quotedPath}, ${quote(chunk)}) WHERE "id" = ${quote(id)};`,
      );
      initialized = true;
    } else {
      out.push(
        `UPDATE "${table}" SET "${column}" = json_set("${column}", ${quotedPath}, json_extract("${column}", ${quotedPath}) || ${quote(chunk)}) WHERE "id" = ${quote(id)};`,
      );
    }
    offset = end;
  }
}

function appendJsonValueUpdates(
  out: string[],
  table: string,
  column: string,
  id: string,
  path: string,
  value: unknown,
): void {
  if (Array.isArray(value)) {
    const appendPath = quote(`${path}[#]`);
    let pendingArgs: string[] = [];
    let pendingBytes = 0;
    const flush = () => {
      if (pendingArgs.length === 0) return;
      out.push(
        `UPDATE "${table}" SET "${column}" = json_insert("${column}", ${pendingArgs.join(", ")}) WHERE "id" = ${quote(id)};`,
      );
      pendingArgs = [];
      pendingBytes = 0;
    };

    for (let index = 0; index < value.length; index += 1) {
      const item = value[index];
      const serialized = JSON.stringify(item) ?? "null";
      const itemBytes = quotedByteLength(serialized);
      if (itemBytes <= UPDATE_CHUNK_BYTES) {
        const argPair = `${appendPath}, json(${quote(serialized)})`;
        const pairBytes = Buffer.byteLength(argPair, "utf8") + 2;
        if (
          pendingArgs.length > 0 &&
          (pendingArgs.length >= MAX_JSON_MUTATION_PAIRS ||
            pendingBytes + pairBytes > UPDATE_CHUNK_BYTES)
        ) {
          flush();
        }
        pendingArgs.push(argPair);
        pendingBytes += pairBytes;
        continue;
      }
      flush();
      const childPath = `${path}[${index}]`;
      if (Array.isArray(item)) {
        out.push(
          `UPDATE "${table}" SET "${column}" = json_insert("${column}", ${appendPath}, json('[]')) WHERE "id" = ${quote(id)};`,
        );
        appendJsonValueUpdates(out, table, column, id, childPath, item);
      } else if (isPlainJsonObject(item)) {
        out.push(
          `UPDATE "${table}" SET "${column}" = json_insert("${column}", ${appendPath}, json('{}')) WHERE "id" = ${quote(id)};`,
        );
        appendJsonValueUpdates(out, table, column, id, childPath, item);
      } else if (typeof item === "string") {
        out.push(
          `UPDATE "${table}" SET "${column}" = json_insert("${column}", ${appendPath}, '') WHERE "id" = ${quote(id)};`,
        );
        appendJsonStringUpdates(out, table, column, id, childPath, item, true);
      } else {
        throw new Error(`${table} ${id}: unsupported oversized JSON array item in ${column}`);
      }
    }
    flush();
    return;
  }

  if (isPlainJsonObject(value)) {
    let pendingArgs: string[] = [];
    let pendingBytes = 0;
    const flush = () => {
      if (pendingArgs.length === 0) return;
      out.push(
        `UPDATE "${table}" SET "${column}" = json_set("${column}", ${pendingArgs.join(", ")}) WHERE "id" = ${quote(id)};`,
      );
      pendingArgs = [];
      pendingBytes = 0;
    };

    for (const [key, entry] of Object.entries(value)) {
      if (entry === undefined) continue;
      const childPath = `${path}.${JSON.stringify(key)}`;
      const quotedPath = quote(childPath);
      const serialized = JSON.stringify(entry) ?? "null";
      const entryBytes = quotedByteLength(serialized);
      if (entryBytes <= UPDATE_CHUNK_BYTES) {
        const argPair = `${quotedPath}, json(${quote(serialized)})`;
        const pairBytes = Buffer.byteLength(argPair, "utf8") + 2;
        if (
          pendingArgs.length > 0 &&
          (pendingArgs.length >= MAX_JSON_MUTATION_PAIRS ||
            pendingBytes + pairBytes > UPDATE_CHUNK_BYTES)
        ) {
          flush();
        }
        pendingArgs.push(argPair);
        pendingBytes += pairBytes;
        continue;
      }
      flush();
      if (Array.isArray(entry)) {
        out.push(
          `UPDATE "${table}" SET "${column}" = json_set("${column}", ${quotedPath}, json('[]')) WHERE "id" = ${quote(id)};`,
        );
        appendJsonValueUpdates(out, table, column, id, childPath, entry);
      } else if (isPlainJsonObject(entry)) {
        out.push(
          `UPDATE "${table}" SET "${column}" = json_set("${column}", ${quotedPath}, json('{}')) WHERE "id" = ${quote(id)};`,
        );
        appendJsonValueUpdates(out, table, column, id, childPath, entry);
      } else if (typeof entry === "string") {
        appendJsonStringUpdates(out, table, column, id, childPath, entry, false);
      } else {
        throw new Error(`${table} ${id}: unsupported oversized JSON property in ${column}`);
      }
    }
    flush();
    return;
  }

  if (typeof value === "string") {
    appendJsonStringUpdates(out, table, column, id, path, value, true);
  }
}

/**
 * Rows too large for one statement: insert oversized text columns as a small
 * prefix and oversized JSON columns as an empty valid shell (`[]` / `{}` / `""`),
 * then append the rest in <= 90 KB statements. Keeping JSON columns valid on
 * every statement ensures `CHECK (json_type(col) = ...)` constraints pass.
 */
function splitLargeRow(
  table: string,
  columns: ColumnInfo[],
  row: Record<string, unknown>,
): string[] {
  const id = row.id;
  if (typeof id !== "string") throw new Error(`${table}: oversized row without id`);
  const pendingText: { column: string; rest: string }[] = [];
  const pendingJson: { column: string; value: unknown }[] = [];
  const values = columns.map((column) => {
    const value = row[column.name];
    if (column.kind === "json" && value != null) {
      const serialized = JSON.stringify(value);
      if (quotedByteLength(serialized) > INITIAL_SPLIT_COLUMN_BYTES) {
        if (Array.isArray(value)) {
          pendingJson.push({ column: column.name, value });
          return quote("[]");
        }
        if (isPlainJsonObject(value)) {
          pendingJson.push({ column: column.name, value });
          return quote("{}");
        }
        if (typeof value === "string") {
          pendingJson.push({ column: column.name, value });
          return quote('""');
        }
      }
      return literal(value, column.kind);
    }
    if (
      typeof value === "string" &&
      quotedByteLength(value) > INITIAL_SPLIT_COLUMN_BYTES
    ) {
      const end = nextQuotedSliceEnd(value, 0, INITIAL_SPLIT_COLUMN_BYTES);
      pendingText.push({ column: column.name, rest: value.slice(end) });
      return quote(value.slice(0, end));
    }
    return literal(value, column.kind);
  });
  const names = columns.map((column) => `"${column.name}"`).join(", ");
  const out = [`INSERT INTO "${table}" (${names}) VALUES (${values.join(", ")});`];
  for (const { column, rest } of pendingText) {
    for (let offset = 0; offset < rest.length; ) {
      const end = nextQuotedSliceEnd(rest, offset, UPDATE_CHUNK_BYTES);
      const chunk = rest.slice(offset, end);
      out.push(`UPDATE "${table}" SET "${column}" = "${column}" || ${quote(chunk)} WHERE "id" = ${quote(id)};`);
      offset = end;
    }
  }
  for (const { column, value } of pendingJson) {
    appendJsonValueUpdates(out, table, column, id, "$", value);
  }
  for (const statement of out) {
    if (Buffer.byteLength(statement, "utf8") > MAX_STATEMENT_BYTES) {
      throw new Error(`${table} ${id}: statement still too large after splitting`);
    }
  }
  return out;
}

/** Undo PostgreSQL COPY text-format escaping (\\, \n, \r, \t, \b, \f, \v). */
export function decodeCopyText(line: string): string {
  const map: Record<string, string> = {
    "\\": "\\", b: "\b", f: "\f", n: "\n", r: "\r", t: "\t", v: "\v",
  };
  return line.replace(/\\([\\bfnrtv])/g, (_match, code: string) => map[code]);
}

function quote(text: string): string {
  return `'${text.replaceAll("'", "''")}'`;
}

export function convert(exportDir: string): { sql: string; counts: Record<string, number> } {
  const columnsByTable = tableColumns();
  const lines: string[] = ["PRAGMA defer_foreign_keys = on;"];
  const counts: Record<string, number> = {};
  const known = new Set(ORDER);
  for (const table of columnsByTable.keys()) {
    if (!known.has(table) && !D1_ONLY.has(table)) {
      throw new Error(`Table ${table} is missing from ORDER.`);
    }
  }

  for (const table of ORDER) {
    const columns = columnsByTable.get(table);
    if (!columns) throw new Error(`Unknown table ${table}`);
    const file = join(exportDir, `${table}.jsonl`);
    if (!existsSync(file)) { counts[table] = 0; continue; }
    const rows = readFileSync(file, "utf8").split(/\r?\n/).filter(Boolean);
    counts[table] = rows.length;
    const names = columns.map((column) => `"${column.name}"`).join(", ");
    for (const line of rows) {
      const row = JSON.parse(decodeCopyText(line)) as Record<string, unknown>;
      const extra = Object.keys(row).filter(
        (key) =>
          !columns.some((c) => c.name === key) &&
          !(DROPPED_COLUMNS[table] ?? []).includes(key),
      );
      if (extra.length > 0) throw new Error(`${table}: unmapped columns ${extra.join(", ")}`);
      const values = columns.map((column) => literal(row[column.name], column.kind)).join(", ");
      const statement = `INSERT INTO "${table}" (${names}) VALUES (${values});`;
      if (Buffer.byteLength(statement, "utf8") <= MAX_STATEMENT_BYTES) {
        lines.push(statement);
        continue;
      }
      lines.push(...splitLargeRow(table, columns, row));
    }
  }
  return { counts, sql: `${lines.join("\n")}\n` };
}

if (import.meta.main) {
  const [exportDir, outFile] = process.argv.slice(2);
  if (!exportDir || !outFile) {
    console.error("usage: bun scripts/pg-export-to-d1.ts <export-dir> <out.sql> [--verify]");
    process.exit(64);
  }
  const { sql, counts } = convert(exportDir);
  writeFileSync(outFile, sql, { mode: 0o600 });
  chmodSync(outFile, 0o600);
  console.error(`Wrote ${outFile}`);

  if (process.argv.includes("--verify")) {
    const { openLocalDatabase, applyLocalMigrations } = await import("../src/db/local");
    const local = openLocalDatabase();
    applyLocalMigrations(local.sqlite);
    local.sqlite.exec("pragma foreign_keys = on");
    local.sqlite.transaction(() => local.sqlite.exec(sql))();
    const fk = local.sqlite.query("pragma foreign_key_check").all();
    let mismatches = 0;
    for (const [table, expected] of Object.entries(counts)) {
      const actual = (local.sqlite.query(`select count(*) as n from "${table}"`).get() as { n: number }).n;
      if (actual !== expected) { mismatches++; console.error(`MISMATCH ${table}: export ${expected}, d1 ${actual}`); }
    }
    console.error(`verify: ${Object.keys(counts).length} tables, ${mismatches} count mismatches, ${fk.length} FK violations`);
    local.close();
    if (mismatches > 0 || fk.length > 0) process.exit(1);
  }
}
