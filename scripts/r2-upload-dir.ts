/**
 * Upload every file under a local directory to an R2 bucket, using the path
 * relative to the directory as the object key (so an `aws s3 sync` download of
 * the S3 attachments bucket maps 1:1 onto R2). Verifies each upload by size and
 * MD5 (R2's ETag for single-part uploads).
 *
 * Requires CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID (run via `cf-vault`).
 * Usage: cf-vault bun scripts/r2-upload-dir.ts <bucket> <local-dir>
 */
import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

const [bucket, root] = process.argv.slice(2);
const token = process.env.CLOUDFLARE_API_TOKEN;
const account = process.env.CLOUDFLARE_ACCOUNT_ID;
const isCleanValue = (value: string | undefined): value is string =>
  Boolean(value) &&
  value!.trim() === value &&
  !/[\u0000-\u001f\u007f]/.test(value!);
const ACCOUNT_ID_PATTERN = /^[a-f0-9]{32}$/i;
const R2_BUCKET_PATTERN = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/;
if (
  !isCleanValue(bucket) ||
  !R2_BUCKET_PATTERN.test(bucket) ||
  !root ||
  !isCleanValue(token) ||
  !isCleanValue(account) ||
  !ACCOUNT_ID_PATTERN.test(account)
) {
  console.error("usage: cf-vault bun scripts/r2-upload-dir.ts <bucket> <local-dir>");
  process.exit(64);
}
let isDirectory = false;
try {
  isDirectory = lstatSync(root).isDirectory();
} catch {
  isDirectory = false;
}
if (!isDirectory) {
  console.error(`local-dir must be an existing directory: ${root}`);
  process.exit(64);
}

const UPLOAD_TIMEOUT_MS = 120_000;

function* walk(directory: string): Generator<string> {
  for (const entry of readdirSync(directory).sort()) {
    const path = join(directory, entry);
    const info = lstatSync(path);
    if (info.isSymbolicLink()) continue;
    if (info.isDirectory()) yield* walk(path);
    else if (info.isFile()) yield path;
  }
}

let uploaded = 0;
let failed = 0;
for (const path of walk(root)) {
  const key = relative(root, path).split("\\").join("/");
  const body = readFileSync(path);
  const md5 = createHash("md5").update(body).digest("hex");
  const url = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(account)}/r2/buckets/${encodeURIComponent(bucket)}/objects/${key
    .split("/")
    .map(encodeURIComponent)
    .join("/")}`;
  const response = await fetch(url, {
    body,
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/octet-stream",
    },
    method: "PUT",
    redirect: "error",
    signal: AbortSignal.timeout(UPLOAD_TIMEOUT_MS),
  });
  const json = (await response.json().catch(() => ({}))) as {
    result?: { etag?: string; size?: number };
    success?: boolean;
  };
  const etag = json.result?.etag
    ?.trim()
    .replace(/^W\//i, "")
    .replaceAll('"', "")
    .toLowerCase();
  const sizeMismatch =
    typeof json.result?.size === "number" && json.result.size !== body.byteLength;
  if (!response.ok || !json.success || (etag && etag !== md5) || sizeMismatch) {
    failed++;
    console.error(`FAILED ${key}: HTTP ${response.status}`);
  } else {
    uploaded++;
  }
}
console.error(`uploaded ${uploaded}, failed ${failed}`);
if (failed > 0) process.exit(1);
