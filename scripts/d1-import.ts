/**
 * Bulk-import a SQL file into a remote D1 database via the D1 import API
 * (init -> upload to presigned R2 URL -> ingest -> poll). The `cf` CLI has no
 * file import, and per-statement queries would be far too slow for ~120k rows.
 *
 * Requires CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID in the environment
 * (run through `cf-vault`). The token is only sent in Authorization headers.
 *
 * Usage: cf-vault bun scripts/d1-import.ts <database-id> <file.sql>
 * Note: D1 blocks the database for the duration of an import.
 */
import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";

const [databaseId, file] = process.argv.slice(2);
const token = process.env.CLOUDFLARE_API_TOKEN;
const account = process.env.CLOUDFLARE_ACCOUNT_ID;
const isCleanValue = (value: string | undefined): value is string =>
  Boolean(value) &&
  value!.trim() === value &&
  !/[\u0000-\u001f\u007f]/.test(value!);
const ACCOUNT_ID_PATTERN = /^[a-f0-9]{32}$/i;
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
if (
  !isCleanValue(databaseId) ||
  !UUID_PATTERN.test(databaseId) ||
  !file ||
  !isCleanValue(token) ||
  !isCleanValue(account) ||
  !ACCOUNT_ID_PATTERN.test(account)
) {
  console.error("usage: cf-vault bun scripts/d1-import.ts <database-id> <file.sql>");
  process.exit(64);
}
let isRegularFile = false;
try {
  isRegularFile = statSync(file).isFile();
} catch {
  isRegularFile = false;
}
if (!isRegularFile) {
  console.error(`file must be an existing regular file: ${file}`);
  process.exit(64);
}

const endpoint = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(account)}/d1/database/${encodeURIComponent(databaseId)}/import`;

const API_TIMEOUT_MS = 60_000;
const UPLOAD_TIMEOUT_MS = 10 * 60_000;
const MAX_POLL_DURATION_MS = 60 * 60_000;

async function call(body: Record<string, unknown>) {
  const response = await fetch(endpoint, {
    body: JSON.stringify(body),
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(API_TIMEOUT_MS),
  });
  const text = await response.text();
  let json: {
    errors?: { message: string }[];
    result?: Record<string, unknown>;
    success?: boolean;
  };
  try {
    json = JSON.parse(text) as typeof json;
  } catch {
    throw new Error(
      `D1 import ${String(body.action)} failed with HTTP ${response.status} (non-JSON response).`,
    );
  }
  if (!response.ok || !json.success) {
    throw new Error(
      `D1 import ${String(body.action)} failed (HTTP ${response.status}): ${JSON.stringify(json.errors)}`,
    );
  }
  return json.result ?? {};
}

const sql = readFileSync(file);
const etag = createHash("md5").update(sql).digest("hex");
console.error(`file ${file}: ${sql.byteLength} bytes, md5 ${etag}`);

const init = await call({ action: "init", etag });
if (typeof init.filename !== "string" || !init.filename) {
  throw new Error("D1 import init did not return a filename.");
}
if (typeof init.upload_url === "string") {
  let uploadUrl: URL;
  try {
    uploadUrl = new URL(init.upload_url);
  } catch {
    throw new Error("D1 import init returned an invalid upload URL.");
  }
  if (
    uploadUrl.protocol !== "https:" ||
    !uploadUrl.hostname ||
    uploadUrl.username ||
    uploadUrl.password
  ) {
    throw new Error("D1 import init returned an unsafe upload URL.");
  }
  const upload = await fetch(uploadUrl.toString(), {
    body: sql,
    method: "PUT",
    redirect: "error",
    signal: AbortSignal.timeout(UPLOAD_TIMEOUT_MS),
  });
  if (!upload.ok) {
    await upload.body?.cancel().catch(() => undefined);
    throw new Error(`upload failed: HTTP ${upload.status}`);
  }
  const uploadedEtag = upload.headers
    .get("etag")
    ?.trim()
    .replace(/^W\//i, "")
    .replaceAll('"', "")
    .toLowerCase();
  if (uploadedEtag && uploadedEtag !== etag) {
    throw new Error(`upload etag mismatch: ${uploadedEtag} != ${etag}`);
  }
  console.error("uploaded");
} else {
  console.error("file already present server-side; skipping upload");
}

const ingest = await call({ action: "ingest", etag, filename: init.filename });
let bookmark = ingest.at_bookmark as string | undefined;
let status = ingest.status as string | undefined;
let last = ingest;
const pollDeadline = Date.now() + MAX_POLL_DURATION_MS;
while (status !== "complete" && status !== "error") {
  if (Date.now() >= pollDeadline) {
    throw new Error(`D1 import timed out while polling (last status: ${String(status)}).`);
  }
  await new Promise((resolve) => setTimeout(resolve, 3_000));
  last = await call({ action: "poll", current_bookmark: bookmark });
  bookmark = (last.at_bookmark as string | undefined) ?? bookmark;
  status = last.status as string | undefined;
  for (const message of (last.messages as string[] | undefined) ?? []) console.error(message);
}

if (status === "error") {
  console.error(`import error: ${String(last.error)}`);
  process.exit(1);
}
const result = last.result as { num_queries?: number; final_bookmark?: string; meta?: Record<string, unknown> };
console.error(
  `import complete: ${result?.num_queries} queries, final bookmark ${result?.final_bookmark}, size_after ${String(result?.meta?.size_after)}`,
);
