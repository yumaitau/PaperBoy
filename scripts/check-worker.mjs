/**
 * Runs the built Worker on workerd with local D1, R2, and Queues and drives the
 * features that only break on the real runtime.
 *
 *   bun run build:vinext && bun run test:worker
 *
 * Bun and Node accept things Workers does not: fetch options workerd throws on,
 * LIKE patterns D1 rejects, batched joins whose columns D1 collapses. Each of
 * those has passed every unit test and would have failed in production.
 *
 * Nothing leaves this machine. Bindings are local, secrets are random, and
 * every outbound request is answered by `outbound` below.
 */
import assert from "node:assert/strict";
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const ORIGIN = "http://localhost:8787";
const SENDER_DOMAIN = "sender.example.com";
const FROM = `Robot <robot@${SENDER_DOMAIN}>`;
const LONG_EMAIL = "accounts-receivable.notifications@billing.example-company.com.au";

// Miniflare is a dependency of the Cloudflare Vite plugin, not of PaperBoy.
const { Miniflare, convertV4MiniflareOptions } = createRequire(
  import.meta.resolve("@cloudflare/vite-plugin"),
)("miniflare");

const files = (directory) =>
  readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name));

const bundle = join(ROOT, ".cloudflare/output/v1/workers/default/bundle");
const modules = files(bundle)
  .filter((path) => /\.(?:js|mjs|json|wasm)$/.test(path))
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

const webhooks = [];
const lookups = [];
const blocked = [];

async function outbound(request) {
  const url = new URL(request.url);
  if (url.hostname === "hooks.example.com") {
    webhooks.push({ body: await request.text(), headers: request.headers });
    return new Response(null, { status: 204 });
  }
  if (url.hostname === "cloudflare-dns.com") {
    const name = url.searchParams.get("name");
    const type = url.searchParams.get("type");
    lookups.push(`${type} ${name}`);
    const data = { A: "93.184.216.34", TXT: '"unrelated"' }[type];
    return new Response(
      JSON.stringify({
        Answer: data ? [{ TTL: 60, data, name, type: { A: 1, TXT: 16 }[type] }] : [],
        Status: 0,
      }),
      { headers: { "content-type": "application/dns-json" } },
    );
  }
  blocked.push(url.origin);
  return new Response("blocked", { status: 502 });
}

const output = [];
const secret = () => randomBytes(32).toString("base64");
const mf = new Miniflare(
  convertV4MiniflareOptions({
    bindings: {
      BETTER_AUTH_SECRET: secret(),
      BETTER_AUTH_URL: ORIGIN,
      PAPERBOY_ATTACHMENT_STORAGE_DRIVER: "r2",
      PAPERBOY_CLOUDFLARE_EMAIL_SENDER_DOMAINS: SENDER_DOMAIN,
      PAPERBOY_DKIM_ENCRYPTION_KEY: secret(),
      PAPERBOY_OPEN_TRACKING_SIGNING_KEY: secret(),
      PAPERBOY_PASSKEY_ORIGIN: ORIGIN,
      PAPERBOY_PUBLIC_SIGNUP_ENABLED: "true",
      PAPERBOY_PUBLIC_URL: "https://paperboy.example.com",
      PAPERBOY_SHARE_SIGNING_KEY: secret(),
      PAPERBOY_UNSUBSCRIBE_SIGNING_KEY: secret(),
      PAPERBOY_WEBHOOK_ENCRYPTION_KEY: secret(),
    },
    compatibilityDate: "2026-12-08",
    compatibilityFlags: ["nodejs_compat"],
    d1Databases: { DB: "paperboy-check" },
    email: { send_email: [{ name: "EMAIL" }] },
    handleRuntimeStdio(stdout, stderr) {
      for (const stream of [stdout, stderr]) {
        stream.on("data", (chunk) => output.push(String(chunk)));
      }
    },
    modules,
    outboundService: outbound,
    queueConsumers: { "paperboy-check-jobs": { maxBatchSize: 10, maxBatchTimeout: 1 } },
    queueProducers: { JOBS: "paperboy-check-jobs" },
    r2Buckets: { ATTACHMENTS: "paperboy-check" },
    serviceBindings: { ASSETS: () => new Response(null, { status: 404 }) },
    unsafeTriggerHandlers: true,
  }),
);

const passed = [];
async function check(name, run) {
  const started = performance.now();
  await run();
  passed.push(name);
  console.log(`  ok  ${name} (${Math.round(performance.now() - started)} ms)`);
}

try {
  const db = await mf.getD1Database("DB");
  const worker = await mf.getWorker();
  const row = (sql, ...values) => db.prepare(sql).bind(...values).first();
  const rows = async (sql, ...values) =>
    (await db.prepare(sql).bind(...values).all()).results;
  const request = (path, init) =>
    mf.dispatchFetch(`${ORIGIN}${path}`, { redirect: "manual", ...init });

  let cookie;
  let domainId;
  let key;
  let orgId;

  async function api(method, path, body, headers = {}) {
    const raw = typeof body === "string";
    const response = await request(path, {
      body: body === undefined || raw ? body : JSON.stringify(body),
      headers: {
        authorization: `Bearer ${key}`,
        ...(body === undefined || raw ? {} : { "content-type": "application/json" }),
        ...headers,
      },
      method,
    });
    const text = await response.text();
    assert.ok(response.ok, `${method} ${path}: ${response.status} ${text.slice(0, 300)}`);
    return text ? JSON.parse(text) : null;
  }

  async function tool(name, args) {
    const response = await request("/api/mcp", {
      body: JSON.stringify({
        id: 1,
        jsonrpc: "2.0",
        method: "tools/call",
        params: { arguments: args, name },
      }),
      headers: {
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${key}`,
        "content-type": "application/json",
      },
      method: "POST",
    });
    const text = await response.text();
    const event = text.split("\n").find((line) => line.startsWith("data:"));
    const { result } = JSON.parse(event ? event.slice("data:".length) : text);
    assert.ok(result && !result.isError, `${name}: ${text.slice(0, 300)}`);
    return result.structuredContent;
  }

  /** Let queued work finish, nudging it the way the per-minute cron does. */
  async function settle(done, what) {
    for (let attempt = 0; attempt < 120; attempt += 1) {
      if (await done()) return;
      if (attempt % 10 === 9) await worker.scheduled({ cron: "* * * * *" });
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    assert.fail(`${what} did not finish: ${output.join("").slice(-600)}`);
  }

  await check("migrations apply to D1", async () => {
    const directory = join(ROOT, "migrations");
    for (const file of readdirSync(directory).filter((name) => name.endsWith(".sql")).sort()) {
      const statements = readFileSync(join(directory, file), "utf8")
        .split("--> statement-breakpoint")
        .map((statement) => statement.trim())
        .filter(Boolean);
      for (const statement of statements) await db.prepare(statement).run();
    }
  });

  await check("sign-up creates a workspace", async () => {
    const email = `owner-${randomUUID()}@example.com`;
    const response = await request("/api/auth/sign-up/email", {
      body: JSON.stringify({ email, name: "Owner", password: randomUUID() }),
      headers: { "content-type": "application/json", origin: ORIGIN },
      method: "POST",
    });
    assert.equal(response.status, 200, await response.text());
    cookie = response.headers.getSetCookie().map((value) => value.split(";")[0]).join("; ");
    assert.equal((await request("/app", { headers: { cookie } })).status, 200);

    const user = await row("select id, active_org_id from users where email = ?", email);
    orgId = user.active_org_id;
    const keyId = randomBytes(12).toString("base64url");
    key = `pb_live_${keyId}_${randomBytes(32).toString("base64url")}`;
    await db
      .prepare(
        "insert into api_keys (id, org_id, name, key_id, key_hash, environment, created_by_user_id) values (?, ?, 'Check', ?, ?, 'live', ?)",
      )
      .bind(randomUUID(), orgId, keyId, createHash("sha256").update(key).digest("hex"), user.id)
      .run();
    await api("PATCH", "/api/v1/providers", { default_provider: "cloudflare-email" });
  });

  await check("domain verification reaches DNS", async () => {
    const created = await tool("paperboy_create_domain", { name: SENDER_DOMAIN });
    domainId = (created.domain ?? created).id;
    await tool("paperboy_verify_domain", { domainId });
    assert.ok(
      lookups.some((lookup) => lookup.startsWith("TXT ") && lookup.endsWith(SENDER_DOMAIN)),
      `No TXT lookup was made: ${lookups.join(", ")}`,
    );
  });

  await check("live email is delivered and its webhook is signed", async () => {
    const { signing_secret: signingSecret } = await api("POST", "/api/v1/webhooks", {
      url: "https://hooks.example.com/paperboy",
    });
    const { id } = await api("POST", "/api/v1/emails", {
      attachments: [{ content: "aGVsbG8=", filename: "hello.txt" }],
      from: FROM,
      html: "<p>Hello</p>",
      subject: "Check",
      to: LONG_EMAIL,
    });
    await settle(
      async () => (await row("select status from messages where id = ?", id)).status === "sent",
      "Delivery",
    );
    const sent = await row("select domain_id from messages where id = ?", id);
    assert.equal(sent.domain_id, domainId, "The message lost its sending domain");
    await settle(
      async () =>
        (await row("select count(*) as n from webhook_deliveries where status <> 'delivered'"))
          .n === 0 && webhooks.length > 0,
      "Webhook delivery",
    );
    const [{ body, headers }] = webhooks;
    const signed = `${headers.get("webhook-id")}.${headers.get("webhook-timestamp")}.${body}`;
    const expected = createHmac("sha256", Buffer.from(signingSecret.slice(6), "base64"))
      .update(signed)
      .digest("base64");
    assert.equal(headers.get("webhook-signature"), `v1,${expected}`);
    assert.ok(lookups.includes("A hooks.example.com"), "The destination was not resolved");

    const { data } = await api("GET", `/api/v1/emails/${id}/attachments`);
    const { download_url } = await api("GET", `/api/v1/emails/${id}/attachments/${data[0].id}`);
    const { pathname, search } = new URL(download_url);
    assert.equal(await (await request(pathname + search)).text(), "hello");
  });

  await check("a 250-recipient broadcast sends to everyone once", async () => {
    const template = await api("POST", "/api/v1/templates", {
      name: "News",
      subject: "Hi {{contact.name}}",
      text: "Hi {{contact.name}}",
    });
    await api("POST", `/api/v1/templates/${template.id}/publish`);
    const audience = await api("POST", "/api/v1/audiences", { name: "Readers" });
    await api("PATCH", "/api/v1/rate-limits", {
      live_limit_per_minute: 10_000,
      test_limit_per_minute: 20_000,
    });
    const contacts = Array.from({ length: 250 }, (_, i) => `reader${i}@example.net,Reader ${i}`);
    await api(
      "POST",
      `/api/v1/audiences/${audience.id}/contacts/import`,
      ["email,name", ...contacts].join("\n"),
      { "content-type": "text/csv" },
    );
    const { data: broadcast } = await api("POST", "/api/v1/broadcasts", {
      audience_id: audience.id,
      from: FROM,
      name: "News",
      template_id: template.id,
    });
    const path = `/api/v1/broadcasts/${broadcast.id}`;
    await settle(
      async () => (await api("GET", path)).data.status === "completed",
      "Broadcast",
    );
    const sent = await row(
      `select count(*) as total, count(distinct "to") as unique_recipients from messages where tags like '%broadcast_id%'`,
    );
    assert.deepEqual(sent, { total: 250, unique_recipients: 250 });
    await api("GET", `${path}/recipients?email=${encodeURIComponent(LONG_EMAIL)}`);
  });

  await check("inbound mail keeps its charset", async () => {
    const response = await request(
      `/cdn-cgi/local/email?from=ann@example.net&to=in@${SENDER_DOMAIN}`,
      {
        body: Buffer.from(
          [
            "From: ann@example.net",
            `To: in@${SENDER_DOMAIN}`,
            "Subject: Menu",
            "Message-ID: <menu@example.net>",
            "Content-Type: text/plain; charset=iso-8859-1",
            "Content-Transfer-Encoding: 8bit",
            "",
            "Crème brûlée",
          ].join("\r\n"),
          "latin1",
        ),
        method: "POST",
      },
    );
    assert.ok(response.ok, (await response.text()).slice(0, 300));
    const received = await row("select text from received_emails where org_id = ?", orgId);
    assert.equal(received?.text.trim(), "Crème brûlée");
  });

  await check("console pages render, including long searches", async () => {
    const query = encodeURIComponent(LONG_EMAIL);
    for (const path of [
      "/app",
      "/app/api-keys",
      "/app/audiences",
      `/app/audiences?contactQuery=${query}`,
      "/app/broadcasts",
      "/app/docs",
      "/app/logs",
      `/app/logs?q=${query}`,
      "/app/organization",
      "/app/overview/export",
      "/app/send",
      "/app/settings",
      "/app/suppressions",
      `/app/suppressions?query=${query}`,
      "/app/templates",
    ]) {
      const response = await request(path, { headers: { cookie } });
      const text = await response.text();
      assert.equal(response.status, 200, `${path}: ${text.slice(0, 200)}`);
    }
  });

  const failures = await rows(
    "select last_error_code from messages where last_error_code is not null union all select last_error_code from webhook_deliveries where last_error_code is not null",
  );
  assert.deepEqual(failures, [], "Some jobs recorded an error");
  assert.deepEqual([...new Set(blocked)], [], "The Worker called an unexpected host");
  const errors = output.join("").split("\n").filter((line) => /PaperBoy .*(?:failed|could not)/i.test(line));
  assert.deepEqual(errors, [], "The Worker logged errors");
  console.log(`${passed.length} Worker checks passed on workerd.`);
} catch (error) {
  console.error(output.join("").slice(-2_000));
  throw error;
} finally {
  await mf.dispose();
}
