/**
 * Postfix pipe CLI: reads one DSN/ARF report on stdin and ingests it.
 *
 * Cloudflare Workers cannot run a pipe transport, and the CLI has no D1
 * binding, so it runs only against a local SQLite database (development, or a
 * self-hosted replica): set PAPERBOY_LOCAL_DATABASE_PATH to that file.
 * Production deployments should send reports to the feedback API instead.
 */
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { MAX_FEEDBACK_REPORT_BYTES } from "@/lib/feedback-core";
import { protocolTimestamp } from "@/lib/time";

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const PRINTABLE_ASCII_TOKEN = /^[\x21-\x7e]+$/;
const MAX_API_KEY_FILE_BYTES = 4_096;

async function readBoundedApiKeyFile(path: string): Promise<string> {
  if (CONTROL_CHARS.test(path)) {
    throw new Error("PaperBoy feedback API key file is invalid.");
  }

  const flags =
    constants.O_RDONLY |
    (typeof constants.O_NONBLOCK === "number" ? constants.O_NONBLOCK : 0);
  const handle = await open(path, flags);

  try {
    const keyFile = await handle.stat();
    if (!keyFile.isFile() || keyFile.size > MAX_API_KEY_FILE_BYTES) {
      throw new Error("PaperBoy feedback API key file is invalid.");
    }

    const buffer = Buffer.alloc(MAX_API_KEY_FILE_BYTES + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(
        buffer,
        offset,
        buffer.length - offset,
        null,
      );
      if (bytesRead === 0) break;
      offset += bytesRead;
    }

    if (offset > MAX_API_KEY_FILE_BYTES) {
      throw new Error("PaperBoy feedback API key file is invalid.");
    }

    return buffer.subarray(0, offset).toString("utf8").trim();
  } finally {
    await handle.close();
  }
}

async function feedbackApiKey(): Promise<string> {
  const direct = process.env.PAPERBOY_FEEDBACK_API_KEY;
  const path = process.env.PAPERBOY_FEEDBACK_API_KEY_FILE;

  if ((direct && path) || (!direct && !path)) {
    throw new Error(
      "Set exactly one of PAPERBOY_FEEDBACK_API_KEY or PAPERBOY_FEEDBACK_API_KEY_FILE.",
    );
  }

  const value = path ? await readBoundedApiKeyFile(path) : (direct as string);

  if (!value || !PRINTABLE_ASCII_TOKEN.test(value)) {
    throw new Error("PaperBoy feedback API key is invalid.");
  }

  return value;
}

async function readReport(): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;

  for await (const chunk of process.stdin) {
    const content = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += content.length;

    if (size > MAX_FEEDBACK_REPORT_BYTES) {
      throw new Error("Feedback report exceeds 10 MiB.");
    }

    chunks.push(content);
  }

  if (size === 0) {
    throw new Error("Feedback report stdin is empty.");
  }

  return Buffer.concat(chunks);
}

async function main() {
  const rawApiKey = await feedbackApiKey();
  const rawDatabasePath = process.env.PAPERBOY_LOCAL_DATABASE_PATH;
  const databasePath =
    rawDatabasePath && !CONTROL_CHARS.test(rawDatabasePath)
      ? rawDatabasePath.trim()
      : "";
  if (!databasePath) {
    throw new Error("Set PAPERBOY_LOCAL_DATABASE_PATH to the local SQLite database.");
  }
  const raw = await readReport();
  const [
    { setDatabase },
    { openLocalDatabase },
    { authenticateApiKey },
    { requireKeyScope },
    { ingestFeedbackReport },
  ] = await Promise.all([
    import("@/db"),
    import("@/db/local"),
    import("@/lib/api-key-auth"),
    import("@/lib/authorization"),
    import("@/lib/feedback"),
  ]);
  const local = openLocalDatabase(databasePath);
  setDatabase(local.db);

  try {
    const principal = await authenticateApiKey(rawApiKey);

    if (!principal) {
      throw new Error("PaperBoy feedback API key could not authenticate.");
    }

    requireKeyScope(principal.scopes, "feedback.ingest");

    const results = await ingestFeedbackReport({
      actorUserId: principal.actorUserId,
      orgId: principal.orgId,
      raw,
    });
    process.stdout.write(
      `${JSON.stringify({
        data: results.map((result) => ({
          classification: result.classification,
          event_id: result.eventId,
          ingested_at: protocolTimestamp(result.createdAt),
          message_id: result.messageId,
          replayed: result.replayed,
          suppressed: result.suppressed,
        })),
        protocol_time_zone: "UTC",
      })}\n`,
    );
  } finally {
    setDatabase(null);
    local.close();
  }
}

void main().catch(() => {
  console.error(
    "PaperBoy could not ingest feedback. Check the API key, report format, tenant correlation, database, and migrations.",
  );
  process.exitCode = 1;
});
