/**
 * Starts the built Worker on workerd with local D1, R2, Queues, and Email
 * bindings. Nothing leaves this machine: secrets are random and every outbound
 * request is answered by `outbound` below.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
export const SENDER_DOMAIN = "sender.example.com";

// Miniflare is a dependency of the Cloudflare Vite plugin, not of PaperBoy.
const { Log, LogLevel, Miniflare, convertV4MiniflareOptions } = createRequire(
  import.meta.resolve("@cloudflare/vite-plugin"),
)("miniflare");

const BUILD = join(ROOT, ".cloudflare/output/v1/workers/default");

/** The production bundle, exactly as it would be deployed. */
function readBundle() {
  const bundle = join(BUILD, "bundle");
  const modules = readdirSync(bundle, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && /\.(?:js|mjs|json|wasm)$/.test(entry.name))
    .map((entry) => join(entry.parentPath, entry.name))
    .map((path) => ({
      contents: readFileSync(path),
      path: relative(bundle, path),
      type: path.endsWith(".wasm")
        ? "CompiledWasm"
        : path.endsWith(".json")
          ? "Text"
          : "ESModule",
    }))
    .sort((a, b) => Number(b.path === "index.js") - Number(a.path === "index.js"));
  assert.equal(modules[0]?.path, "index.js", "Run `bun run build:vinext` first.");
  return modules;
}

async function applyMigrations(db) {
  const directory = join(ROOT, "migrations");
  for (const file of readdirSync(directory).filter((name) => name.endsWith(".sql")).sort()) {
    const statements = readFileSync(join(directory, file), "utf8")
      .split("--> statement-breakpoint")
      .map((statement) => statement.trim())
      .filter(Boolean);
    for (const statement of statements) await db.prepare(statement).run();
  }
}

export async function startLocalWorker({ port } = {}) {
  const origin = `http://localhost:${port ?? 8787}`;
  /** Requests the Worker made, by kind, and what the mail binding says it was given. */
  const traffic = { amazon: [], blocked: [], lookups: [], mail: [], webhooks: [] };
  const output = [];

  async function outbound(request) {
    const url = new URL(request.url);
    if (url.hostname === "hooks.example.com") {
      traffic.webhooks.push({ body: await request.text(), headers: request.headers });
      return new Response(null, { status: 204 });
    }
    if (url.hostname === "email.ap-southeast-2.amazonaws.com") {
      const { pathname } = url;
      traffic.amazon.push({ authorization: request.headers.get("authorization"), pathname });
      return Response.json(
        pathname.endsWith("/account")
          ? {
              ProductionAccessEnabled: true,
              SendQuota: { Max24HourSend: 50_000, MaxSendRate: 14, SentLast24Hours: 0 },
              SendingEnabled: true,
            }
          : pathname.endsWith("/identities")
            ? {
                EmailIdentities: [
                  { IdentityName: SENDER_DOMAIN, IdentityType: "DOMAIN", SendingEnabled: true, VerificationStatus: "SUCCESS" },
                ],
              }
            : { MessageId: `ses-${traffic.amazon.length}` },
      );
    }
    if (url.hostname === "cloudflare-dns.com") {
      const name = url.searchParams.get("name");
      const type = url.searchParams.get("type");
      traffic.lookups.push(`${type} ${name}`);
      const data = { A: "93.184.216.34", TXT: '"unrelated"' }[type];
      return new Response(
        JSON.stringify({
          Answer: data ? [{ TTL: 60, data, name, type: { A: 1, TXT: 16 }[type] }] : [],
          Status: 0,
        }),
        { headers: { "content-type": "application/dns-json" } },
      );
    }
    traffic.blocked.push(url.origin);
    return new Response("blocked", { status: 502 });
  }

  // The local mail binding writes each part of an email to a file and logs where.
  class MailLog extends Log {
    log(message) {
      if (message.includes("send_email binding")) traffic.mail.push(message);
    }
  }

  const modules = readBundle();
  const config = JSON.parse(readFileSync(join(BUILD, "worker.config.json"), "utf8"));
  const { maxBatchSize, maxBatchTimeout } = config.triggers.find(({ type }) => type === "queue");
  const secret = () => randomBytes(32).toString("base64");
  const mf = new Miniflare(
    convertV4MiniflareOptions({
      assets: {
        assetConfig: { html_handling: "none", not_found_handling: "none" },
        binding: "ASSETS",
        directory: join(BUILD, "assets"),
        routerConfig: { has_user_worker: true },
        run_worker_first: config.assets.runWorkerFirst,
      },
      bindings: {
        AWS_SES_ACCESS_KEY_ID: `AKIA${randomBytes(8).toString("hex").toUpperCase()}`,
        AWS_SES_REGION: "ap-southeast-2",
        AWS_SES_SECRET_ACCESS_KEY: secret(),
        BETTER_AUTH_SECRET: secret(),
        BETTER_AUTH_URL: origin,
        PAPERBOY_ATTACHMENT_STORAGE_DRIVER: "r2",
        PAPERBOY_CLOUDFLARE_EMAIL_SENDER_DOMAINS: SENDER_DOMAIN,
        PAPERBOY_DKIM_ENCRYPTION_KEY: secret(),
        PAPERBOY_OPEN_TRACKING_SIGNING_KEY: secret(),
        PAPERBOY_PASSKEY_ORIGIN: origin,
        PAPERBOY_PUBLIC_SIGNUP_ENABLED: "true",
        PAPERBOY_PUBLIC_URL: "https://paperboy.example.com",
        PAPERBOY_SHARE_SIGNING_KEY: secret(),
        PAPERBOY_UNSUBSCRIBE_SIGNING_KEY: secret(),
        PAPERBOY_WEBHOOK_ENCRYPTION_KEY: secret(),
      },
      compatibilityDate: config.compatibilityDate,
      compatibilityFlags: config.compatibilityFlags,
      d1Databases: { DB: "paperboy-check" },
      email: { send_email: [{ name: "EMAIL" }] },
      handleStructuredLogs({ level, message }) {
        output.push(`${level}: ${message}\n`);
      },
      host: "127.0.0.1",
      log: new MailLog(LogLevel.INFO),
      modules,
      outboundService: outbound,
      port: port ?? 0,
      queueConsumers: { "paperboy-check-jobs": { maxBatchSize, maxBatchTimeout } },
      queueProducers: { JOBS: "paperboy-check-jobs" },
      r2Buckets: { ATTACHMENTS: "paperboy-check" },
      unsafeTriggerHandlers: true,
    }),
  );
  const db = await mf.getD1Database("DB");
  await applyMigrations(db);
  return { db, mf, origin, output: () => output.join(""), traffic, worker: await mf.getWorker() };
}
