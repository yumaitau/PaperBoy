import "./support/d1-test-env";
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { installTestDatabase, type LocalDatabase } from "../src/db/local";
import { apiKeys, messages, orgMembers, orgs } from "../src/db/schema";
import { API_GUIDES } from "../src/lib/api-guides";
import { generateApiKey } from "../src/lib/api-key-crypto";
import {
  flushJobDispatches,
  setJobQueueProducer,
  type JobMessage,
} from "../src/lib/job-queue";
import { runJob } from "../worker/jobs";
import { createContractClient, type ContractCall } from "./helpers/api-contract";
import { createFuzzer } from "./helpers/api-fuzz";
import { seedMember, seedOrg } from "./helpers/d1-seed";

/**
 * Drives every documented REST operation through its real route file, services
 * and database, and validates each response against openapi.yaml. The tests run
 * in order and share one organisation, as one client's session would.
 */

// Each test makes many requests; leave headroom for a loaded machine.
setDefaultTimeout(60_000);

const ORIGIN = "https://paperboy.example.com";
const FROM = "Robot <robot@sender.example.com>";
const LONG_EMAIL = "accounts-receivable.notifications@billing.example-company.com.au";
const key = () => randomBytes(32).toString("base64");

let local: LocalDatabase;
let orgId: string;
let client: ReturnType<typeof createContractClient>;
let testKey: string;
let memberKey: string;
let unscopedKey: string;
let attachments: string;
let jobs: JobMessage[];
const previousEnvironment = { ...process.env };
const realFetch = globalThis.fetch;
const received: string[] = [];

const call = (method: string, path: string, input?: ContractCall) =>
  client.call(method, path, input);

/** Report everything the section got wrong at once, then start clean. */
function expectContract(): void {
  expect(client.problems.splice(0)).toEqual([]);
}

async function runJobs(): Promise<void> {
  for (let round = 0; round < 10; round += 1) {
    await flushJobDispatches();
    const batch = jobs.splice(0);
    if (batch.length === 0) return;
    for (const job of batch) await runJob(job);
  }
}

async function createKey(
  environment: "live" | "test",
  userId: string,
  scopes?: string[],
  owner = orgId,
): Promise<string> {
  const generated = generateApiKey(environment);
  await local.db.insert(apiKeys).values({
    createdByUserId: userId,
    environment,
    keyHash: generated.keyHash,
    keyId: generated.keyId,
    name: `Contract ${environment}`,
    orgId: owner,
    scopes,
  });
  return generated.rawKey;
}

/** DNS answers with a public address; webhooks go to an in-process receiver. */
const stubFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const request = new Request(input, init);
  const url = new URL(request.url);
  if (url.hostname === "hooks.example.com") {
    received.push(await request.text());
    return new Response("ok");
  }
  const name = url.searchParams.get("name");
  if (name) {
    const isA = ["1", "A"].includes(url.searchParams.get("type") ?? "A");
    return Response.json({
      Answer: isA ? [{ TTL: 60, data: "93.184.216.34", name, type: 1 }] : [],
      Status: 0,
    });
  }
  throw new Error(`Unexpected outbound request to ${url.origin}`);
}) as typeof fetch;

beforeAll(async () => {
  attachments = await mkdtemp(join(tmpdir(), "paperboy-contract-"));
  Object.assign(process.env, {
    PAPERBOY_ATTACHMENT_STORAGE_DRIVER: "local",
    PAPERBOY_ATTACHMENT_STORAGE_PATH: attachments,
    PAPERBOY_CLOUDFLARE_EMAIL_SENDER_DOMAINS: "sender.example.com",
    PAPERBOY_OPEN_TRACKING_SIGNING_KEY: key(),
    PAPERBOY_PUBLIC_URL: ORIGIN,
    PAPERBOY_SHARE_SIGNING_KEY: key(),
    PAPERBOY_UNSUBSCRIBE_SIGNING_KEY: key(),
    PAPERBOY_WEBHOOK_ENCRYPTION_KEY: key(),
  });
  // One test asks for the answer without a mail server; CI has one.
  delete process.env.SMTP_URL;
  (globalThis as { __PAPERBOY_ENV__?: unknown }).__PAPERBOY_ENV__ = {
    EMAIL: { send: async () => ({ messageId: `<${randomUUID()}@cf.example>` }) },
  };
  globalThis.fetch = stubFetch;

  local = installTestDatabase();
  jobs = [];
  setJobQueueProducer({ send: async (job) => void jobs.push(job) });
  orgId = await seedOrg(local.db);
  await local.db
    .update(orgs)
    .set({ outboundProvider: "cloudflare-email" })
    .where(eq(orgs.id, orgId));
  const userId = await seedMember(local.db, [orgId], undefined, "owner");
  testKey = await createKey("test", userId);
  unscopedKey = await createKey("live", userId, []);
  const memberId = await seedMember(local.db, [orgId]);
  await local.db.update(orgMembers).set({ role: "member" }).where(eq(orgMembers.userId, memberId));
  memberKey = await createKey("live", memberId);
  const otherOrgId = await seedOrg(local.db);
  await local.db
    .update(orgs)
    .set({ outboundProvider: "cloudflare-email" })
    .where(eq(orgs.id, otherOrgId));
  const strangerId = await seedMember(local.db, [otherOrgId], undefined, "owner");
  client = createContractClient({
    key: await createKey("live", userId),
    origin: ORIGIN,
    strangerKey: await createKey("live", strangerId, undefined, otherOrgId),
  });
});

afterAll(async () => {
  await flushJobDispatches();
  setJobQueueProducer(null);
  globalThis.fetch = realFetch;
  delete (globalThis as { __PAPERBOY_ENV__?: unknown }).__PAPERBOY_ENV__;
  for (const name of Object.keys(process.env)) {
    if (!(name in previousEnvironment)) delete process.env[name];
  }
  Object.assign(process.env, previousEnvironment);
  local.close();
  await rm(attachments, { force: true, recursive: true });
});

test("every private operation requires a key, and a key with its scope", async () => {
  const operations = client.operations.filter(({ isPublic }) => !isPublic);
  expect(operations.length).toBeGreaterThan(100);
  for (const { bodyTypes, method, path } of operations) {
    const body = bodyTypes.length ? "{}" : undefined;
    await call(method, path, { body, key: null, status: 401 });
    await call(method, path, { body, key: unscopedKey, status: 403 });
  }
  expectContract();
});

test("a member's unrestricted key cannot change anything", async () => {
  const accepted: string[] = [];
  for (const { bodyTypes, isPublic, method, path } of client.operations) {
    // Previewing a template only renders it, which members may do.
    if (isPublic || method === "GET" || path.endsWith("/preview")) continue;
    const [type] = bodyTypes;
    const response = await client.send(method, path, {
      body: type ? (path.endsWith("/batch") ? "[{}]" : "{}") : undefined,
      headers: type ? { "content-type": type } : {},
      key: memberKey,
    });
    if (response.status !== 403) accepted.push(`${method} ${path}: ${response.status}`);
  }
  expect(accepted).toEqual([]);
});

test("every operation with a body bounds it and rejects malformed JSON", async () => {
  for (const { bodyTypes, isPublic, method, path } of client.operations) {
    const [type] = bodyTypes;
    if (!type || isPublic) continue;
    await call(method, path, {
      body: "{}",
      headers: { "content-length": String(1024 ** 3), "content-type": type },
      status: 413,
    });
    if (type !== "application/json") continue;
    await call(method, path, { body: "{", headers: { "content-type": type }, status: 400 });
  }
  expectContract();
});

test("settings, API keys, and webhooks", async () => {
  await call("GET", "/api/v1/providers");
  await call("PATCH", "/api/v1/providers", { body: { default_provider: "cloudflare-email" } });
  await call("POST", "/api/v1/providers/test", { body: { provider: "cloudflare-email" } });
  await call("POST", "/api/v1/providers/test", { body: { provider: "smtp" }, status: 422 });
  await call("GET", "/api/v1/rate-limits");
  await call("PATCH", "/api/v1/rate-limits", {
    body: { live_limit_per_minute: 500, test_limit_per_minute: 900 },
  });
  await call("PATCH", "/api/v1/rate-limits", { body: { nope: 1 }, status: 422 });
  await call("GET", "/api/v1/open-tracking");
  await call("PATCH", "/api/v1/open-tracking", { body: { enabled: true } });

  await call("GET", "/api/v1/api-keys");
  const created = await call("POST", "/api/v1/api-keys", { body: { name: "Contract" } });
  await call("GET", `/api/v1/api-keys/${created.id}`);
  await call("PATCH", `/api/v1/api-keys/${created.id}`, { body: { name: "Renamed" } });
  await call("DELETE", `/api/v1/api-keys/${created.id}`);
  await call("GET", "/api/v1/api-keys", { key: null, status: 401 });

  const webhook = await call("POST", "/api/v1/webhooks", {
    body: { url: "https://hooks.example.com/paperboy" },
  });
  await call("POST", "/api/v1/webhooks", { body: { url: "http://10.0.0.1/" }, status: 422 });
  // An unsupported field is not reported as a bad URL.
  const extra = await call("POST", "/api/v1/webhooks", {
    body: { events: ["email.sent"], url: "https://hooks.example.com/paperboy" },
    status: 422,
  });
  expect(extra.error.code).toBe("validation_error");
  await call("GET", "/api/v1/webhooks");
  await call("GET", `/api/v1/webhooks/${webhook.id}`);
  await call("PATCH", `/api/v1/webhooks/${webhook.id}`, { body: { enabled: true } });
  expectContract();
});

test("sending, delivery, events, attachments, sharing, and metrics", async () => {
  const send = (body: object, input: ContractCall = {}) =>
    call("POST", "/api/v1/emails", {
      ...input,
      body: { from: FROM, subject: "Contract", text: "Hello", to: "reader@example.net", ...body },
    });

  const email = await send({
    attachments: [
      {
        content: Buffer.from("hello").toString("base64"),
        filename: "hello.txt",
      },
    ],
    html: '<p>Hi <a href="https://example.com/x">link</a></p>',
    to: LONG_EMAIL,
  });
  await send({}, { key: testKey });
  await send({ from: "nope" }, { status: 422 });
  await send({ from: "Robot <robot@unverified.example.net>" }, { status: 422 });
  await send({ text: "x".repeat(21 * 1024 * 1024) }, { status: 413 });
  await call("POST", "/api/v1/emails", {
    body: "{",
    headers: { "content-type": "application/json" },
    status: 400,
  });

  const headers = { "idempotency-key": "contract-1" };
  const first = await send({}, { headers });
  const replay = await send({}, { headers });
  expect(replay.id).toBe(first.id);
  await send({ subject: "Different" }, { headers, status: 409 });

  const batch = (key?: string) =>
    call("POST", "/api/v1/emails/batch", {
      body: ["a", "b"].map((name) => ({
        from: FROM,
        subject: name,
        text: name,
        to: `${name}@example.net`,
      })),
      headers: { "content-type": "application/json", ...(key ? { "idempotency-key": key } : {}) },
      status: key?.includes(" ") ? 422 : undefined,
    });
  await batch();
  expect((await batch("batch-1")).data).toEqual((await batch("batch-1")).data);
  await batch("two words");

  const soon = new Date(Date.now() + 3_600_000).toISOString();
  const later = new Date(Date.now() + 7_200_000).toISOString();
  const scheduled = await send({ scheduled_at: soon });
  await call("PATCH", `/api/v1/emails/${scheduled.id}`, { body: { scheduled_at: later } });
  await call("POST", `/api/v1/emails/${scheduled.id}/cancel`);
  await call("POST", `/api/v1/emails/${scheduled.id}/cancel`, { status: 422 });

  await runJobs();
  const [sent] = await local.db.select().from(messages).where(eq(messages.id, email.id));
  expect(sent.status).toBe("sent");

  await call("POST", `/api/v1/emails/${email.id}/retry`, { status: 422 });
  await call("POST", `/api/v1/emails/${randomUUID()}/retry`, { status: 404 });
  await local.db
    .update(messages)
    .set({ failedAt: new Date(), failureReason: "Provider was down.", sentAt: null, status: "failed" })
    .where(eq(messages.id, first.id));
  const failed = await call("GET", "/api/v1/emails?status=failed");
  expect(failed.data.map((row: { id: string }) => row.id)).toEqual([first.id]);
  expect(failed.total).toBe(1);
  await call("GET", "/api/v1/emails?status=lost", { status: 422 });
  const again = await call("POST", `/api/v1/emails/${first.id}/retry`);
  expect(again.status).toBe("queued");
  await runJobs();
  expect((await call("GET", `/api/v1/emails/${first.id}`)).status).toBe("sent");

  await call("GET", "/api/v1/emails?limit=5");
  await call("GET", `/api/v1/emails/${email.id}`);
  await call("GET", `/api/v1/emails/${randomUUID()}`, { status: 404 });
  await call("GET", `/api/v1/emails/${email.id}/events`);
  await call("GET", "/api/v1/emails/metrics");
  await call("GET", "/api/v1/emails/metrics?dimensions=domain");

  const listed = await call("GET", `/api/v1/emails/${email.id}/attachments`);
  const attachment = await call(
    "GET",
    `/api/v1/emails/${email.id}/attachments/${listed.data[0].id}`,
  );
  expect(attachment.content_type).toBe("text/plain");
  expect(await call("GET", attachment.download_url, { key: null })).toBe("hello");
  await call("GET", "/api/v1/attachments/download?token=nope", { key: null, status: 404 });

  const shared = await call("POST", `/api/v1/emails/${email.id}/share`, {
    body: { expires_in: "1 hour" },
  });
  const token = shared.url.split("/").at(-1);
  await call("GET", `/api/v1/shared/${token}`, { key: null });
  await call("GET", "/api/v1/shared/nope", { key: null, status: 404 });

  const pixel = /\/o\/[^"]+/.exec(sent.html ?? "")?.[0];
  expect(pixel).toBeString();
  await call("GET", pixel!, { key: null });
  await call("GET", `/c/${email.id}/nope`, { key: null, status: 404 });
  expectContract();
});

test("webhook deliveries can be listed, inspected, and replayed", async () => {
  expect(received.length).toBeGreaterThan(0);
  const [webhook] = (await call("GET", "/api/v1/webhooks")).data;
  const events = await call("GET", `/api/v1/webhooks/${webhook.id}/events`);
  const base = `/api/v1/webhooks/${webhook.id}/events/${events.data[0].id}`;
  await call("GET", base);
  await call("GET", `${base}/attempts`);
  await call("POST", `${base}/replay`);
  await call("PUT", "/api/v1/webhooks", { body: { url: "https://hooks.example.com/moved" } });
  await call("DELETE", `/api/v1/webhooks/${webhook.id}`);
  expectContract();
});

test("contacts, segments, topics, properties, and imports", async () => {
  const segment = await call("POST", "/api/v1/segments", { body: { name: "Readers" } });
  await call("POST", "/api/v1/segments", { body: { name: "Readers" }, status: 409 });
  const topic = await call("POST", "/api/v1/topics", {
    body: { default_subscription: "opt_in", name: "News" },
  });
  const property = await call("POST", "/api/v1/contact-properties", {
    body: { fallback_value: "free", key: "plan", type: "string" },
  });
  const contact = await call("POST", "/api/v1/contacts", {
    body: {
      email: "reader@example.net",
      first_name: "Ada",
      properties: { plan: "pro" },
      segments: [{ id: segment.id }],
      topics: [{ id: topic.id, subscription: "opt_in" }],
    },
  });
  await call("POST", "/api/v1/contacts", { body: { email: "nope" }, status: 422 });
  const unknown = randomUUID();
  await call("POST", "/api/v1/contacts", {
    body: { email: "other@example.net", segments: [{ id: unknown }] },
    status: 404,
  });
  await call("GET", "/api/v1/contacts?segment_id=nope", { status: 404 });
  await call("POST", "/api/v1/contacts/imports", {
    body: { csv: "email\nother@example.net", segments: [{ id: unknown }] },
    status: 404,
  });
  await call("GET", "/api/v1/contacts");
  await call("GET", `/api/v1/contacts?segment_id=${segment.id}`);
  await call("GET", `/api/v1/contacts/${contact.id}`);
  await call("GET", `/api/v1/contacts/${encodeURIComponent("reader@example.net")}`);
  await call("PATCH", `/api/v1/contacts/${contact.id}`, { body: { unsubscribed: true } });
  await call("GET", `/api/v1/contacts/${contact.id}/segments`);
  await call("DELETE", `/api/v1/contacts/${contact.id}/segments/${segment.id}`);
  await call("POST", `/api/v1/contacts/${contact.id}/segments/${segment.id}`);
  await call("GET", `/api/v1/contacts/${contact.id}/topics`);
  await call("PATCH", `/api/v1/contacts/${contact.id}/topics`, {
    body: { topics: [{ id: topic.id, subscription: "opt_out" }] },
  });

  const form = new FormData();
  form.set("file", new File([`email\nimported@example.net\n${LONG_EMAIL}`], "contacts.csv"));
  form.set("segments", JSON.stringify([{ id: segment.id }]));
  const imported = await call("POST", "/api/v1/contacts/imports", { body: form });
  await call("GET", "/api/v1/contacts/imports");
  await call("GET", `/api/v1/contacts/imports/${imported.id}`);

  for (const [collection, id, patch] of [
    ["segments", segment.id, { name: "Subscribers" }],
    ["topics", topic.id, { name: "Updates" }],
    ["contact-properties", property.id, { fallback_value: "none" }],
  ] as const) {
    await call("GET", `/api/v1/${collection}`);
    await call("GET", `/api/v1/${collection}/${id}`);
    await call("PATCH", `/api/v1/${collection}/${id}`, { body: patch });
    await call("DELETE", `/api/v1/${collection}/${id}`);
    await call("GET", `/api/v1/${collection}/${id}`, { status: 404 });
  }
  // A contact may be named by address, but the answer always gives its ID.
  const deleted = await call("DELETE", `/api/v1/contacts/${encodeURIComponent("reader@example.net")}`);
  expect(deleted).toEqual({ deleted: true, id: contact.id });
  expectContract();
});

test("audiences, templates, and broadcasts", async () => {
  const template = await call("POST", "/api/v1/templates", {
    body: { html: "<p>Hi {{contact.name}}</p>", name: "News", subject: "News", text: "Hi" },
  });
  await call("GET", "/api/v1/templates");
  await call("GET", `/api/v1/templates/${template.id}`);
  await call("PATCH", `/api/v1/templates/${template.id}`, { body: { subject: "Fresh news" } });
  await call("PATCH", `/api/v1/templates/${template.id}`, {
    body: { html: "\u0000" },
    status: 422,
  });
  await call("POST", `/api/v1/templates/${template.id}/preview`, {
    body: { data: { contact: { name: "Ada" } } },
  });
  await call("POST", `/api/v1/templates/${template.id}/publish`);
  const copy = await call("POST", `/api/v1/templates/${template.id}/duplicate`);
  await call("DELETE", `/api/v1/templates/${copy.id}`);

  const audience = await call("POST", "/api/v1/audiences", { body: { name: "Everyone" } });
  const base = `/api/v1/audiences/${audience.id}`;
  await call("GET", "/api/v1/audiences");
  await call("GET", base);
  await call("PATCH", base, { body: { name: "All readers" } });
  const contact = await call("POST", `${base}/contacts`, {
    body: { email: "first@example.net", name: "First" },
  });
  await call("POST", `${base}/contacts`, { body: { email: "first@example.net" }, status: 409 });
  await call("GET", `${base}/contacts`);
  await call("GET", `${base}/contacts/${contact.id}`);
  await call("PATCH", `${base}/contacts/${contact.id}`, { body: { name: "Renamed" } });
  await call("POST", `${base}/contacts/import`, {
    body: `email,name\nsecond@example.net,Second\n${LONG_EMAIL},Long`,
    headers: { "content-type": "text/csv" },
  });
  await call("POST", `${base}/contacts/import`, { body: { csv: "email" }, status: 415 });
  await call("PATCH", `${base}/contacts/${contact.id}`, {
    body: { email: LONG_EMAIL },
    status: 409,
  });

  const create = (body: object = {}, status?: number) =>
    call("POST", "/api/v1/broadcasts", {
      body: {
        audience_id: audience.id,
        from: FROM,
        name: "Newsletter",
        template_id: template.id,
        ...body,
      },
      status,
    });
  await create({ subject: "nope" }, 422);
  const tomorrow = new Date(Date.now() + 86_400_000).toISOString();
  const retry = (key: string, name: string, status?: number) =>
    call("POST", "/api/v1/broadcasts", {
      body: {
        audience_id: audience.id,
        from: FROM,
        name,
        scheduled_for: tomorrow,
        template_id: template.id,
      },
      headers: { "content-type": "application/json", "idempotency-key": key },
      status,
    });
  const once = await retry("edition-1", "Once");
  expect((await retry("edition-1", "Once")).data.id).toBe(once.data.id);
  await retry("edition-1", "Another", 409);
  await retry("not one word", "Once", 422);
  const { data: planned } = await create({ scheduled_for: tomorrow });
  await call("PATCH", `/api/v1/broadcasts/${planned.id}`, { body: { name: "Renamed" } });
  await call("POST", `/api/v1/broadcasts/${planned.id}/pause`, { status: 409 });
  await call("POST", `/api/v1/broadcasts/${planned.id}/resume`, { status: 409 });
  await call("POST", `/api/v1/broadcasts/${planned.id}/cancel`);
  await call("DELETE", `/api/v1/broadcasts/${planned.id}`);

  const { data: running } = await create();
  await call("PATCH", `/api/v1/broadcasts/${running.id}`, { body: { name: "Late" }, status: 409 });
  await call("DELETE", `/api/v1/broadcasts/${running.id}`, { status: 409 });
  await call("POST", `/api/v1/broadcasts/${running.id}/pause`);
  await call("POST", `/api/v1/broadcasts/${running.id}/resume`);
  await call("POST", `/api/v1/broadcasts/${running.id}/send`, { body: {}, status: 409 });
  await runJobs();
  const finished = await call("GET", `/api/v1/broadcasts/${running.id}`);
  expect(finished.data.status).toBe("completed");
  await call("POST", `/api/v1/broadcasts/${running.id}/cancel`, { status: 409 });
  await call("GET", "/api/v1/broadcasts");
  await call("GET", `/api/v1/broadcasts/${running.id}/recipients`);
  await call(
    "GET",
    `/api/v1/broadcasts/${running.id}/recipients?email=${encodeURIComponent(LONG_EMAIL)}`,
  );
  await call("GET", `/api/v1/broadcasts/${running.id}/clicked-links`);

  const { data: due } = await create({ scheduled_for: tomorrow });
  await call("POST", `/api/v1/broadcasts/${due.id}/send`, { body: {} });
  await call("DELETE", `${base}/contacts/${contact.id}`);
  const empty = await call("POST", "/api/v1/audiences", { body: { name: "Empty" } });
  await create({ audience_id: empty.id }, 409);
  await call("DELETE", `/api/v1/audiences/${empty.id}`);
  expectContract();
});

test("suppressions", async () => {
  const created = await call("POST", "/api/v1/suppressions", {
    body: { email: "blocked@example.net", reason: "manual" },
  });
  await call("POST", "/api/v1/emails", {
    body: { from: FROM, subject: "No", text: "No", to: "blocked@example.net" },
    status: 422,
  });
  await call("GET", "/api/v1/suppressions");
  await call("GET", `/api/v1/suppressions/${created.id}`);
  await call("POST", "/api/v1/suppressions", {
    body: { email: "blocked@example.net" },
    status: 409,
  });
  await call("POST", "/api/v1/suppressions", { body: { email: "taken@example.net" } });
  await call("PATCH", `/api/v1/suppressions/${created.id}`, {
    body: { email: "taken@example.net" },
    status: 409,
  });
  await call("PATCH", `/api/v1/suppressions/${created.id}`, {
    body: { email: "moved@example.net" },
  });
  await call("POST", "/api/v1/suppressions/import", {
    body: `email,reason\n${LONG_EMAIL},manual`,
    headers: { "content-type": "text/csv" },
  });
  await call("POST", "/api/v1/suppressions/import", { body: { csv: "email" }, status: 415 });
  await call("DELETE", `/api/v1/suppressions/${created.id}`);
  expectContract();
});

test("events and automations", async () => {
  const event = await call("POST", "/api/v1/events", { body: { name: "user.signed_up" } });
  await call("GET", "/api/v1/events");
  await call("GET", `/api/v1/events/${event.id}`);
  await call("PATCH", `/api/v1/events/${event.id}`, { body: { schema: { plan: "string" } } });
  const automation = await call("POST", "/api/v1/automations", {
    body: {
      connections: [],
      name: "Welcome",
      status: "enabled",
      steps: [{ event: "user.signed_up", key: "start", type: "trigger" }],
    },
  });
  await call("POST", "/api/v1/automations", { body: { name: "x", steps: [] }, status: 422 });
  await call("POST", "/api/v1/events/send", {
    body: { email: "reader@example.net", event: "user.signed_up", payload: { plan: "pro" } },
  });
  const base = `/api/v1/automations/${automation.id}`;
  await call("GET", "/api/v1/automations");
  await call("GET", base);
  await call("PATCH", base, { body: { name: "Welcome aboard" } });
  const runs = await call("GET", `${base}/runs`);
  await call("GET", `${base}/runs/${runs.data[0].id}`);
  expect((await call("GET", `${base}/runs?limit=5&after=${runs.data[0].id}`)).data).toEqual([]);
  await call("GET", `${base}/runs?limit=0`, { status: 422 });
  const copy = await call("POST", `${base}/duplicate`);
  await call("POST", `${base}/stop`);
  await call("DELETE", `/api/v1/automations/${copy.id}`);
  await call("DELETE", `/api/v1/events/${event.id}`);
  expectContract();
});

test("inbound mail and provider events", async () => {
  const email = [
    "From: Ann <ann@example.net>",
    "To: in@sender.example.com",
    "Subject: Inbound",
    "Message-ID: <contract@example.net>",
    'Content-Type: multipart/mixed; boundary="b"',
    "",
    "--b",
    "Content-Type: text/plain",
    "",
    "Hello",
    "--b",
    'Content-Type: text/plain; name="note.txt"',
    'Content-Disposition: attachment; filename="note.txt"',
    "",
    "note",
    "--b--",
    "",
  ].join("\r\n");
  const stored = await call("POST", "/api/v1/received-emails", { body: { email } });
  await call("POST", "/api/v1/received-emails", { body: {}, status: 422 });
  const received = await call("GET", "/api/v1/received-emails?limit=5");
  expect(received.data).toMatchObject([{ attachment_count: 1, id: stored.id }]);
  await call("GET", `/api/v1/received-emails?after=${stored.id}`);
  await call("GET", "/api/v1/received-emails?limit=0", { status: 422 });
  const base = `/api/v1/received-emails/${stored.id}`;
  await call("GET", base);
  const listed = await call("GET", `${base}/attachments`);
  await call("GET", `${base}/attachments/${listed.data[0].id}`);

  await call("POST", "/api/v1/providers/aws-ses/events", { body: {}, status: 422 });
  await call("POST", `/api/v1/providers/aws-ses/events/${orgId}`, {
    body: "{}",
    key: null,
    status: 404,
  });
  expectContract();
});

test("request logs", async () => {
  await flushJobDispatches();
  const logs = await call("GET", "/api/v1/logs");
  await call("GET", `/api/v1/logs/${logs.data[0].id}`);
  await call("GET", `/api/v1/logs/${randomUUID()}`, { status: 404 });
  await call("GET", `/api/v1/logs?after=${randomUUID()}`, { status: 404 });
  expectContract();
});

test("every example in the API guides works as written", async () => {
  // Real records stand in for the sample IDs that the examples use.
  const ids: Record<string, string> = {};
  let broadcastBody = "";
  const { id: audienceId } = await call("POST", "/api/v1/audiences", { body: { name: "Guide" } });
  await call("POST", `/api/v1/audiences/${audienceId}/contacts`, {
    body: { email: "reader@example.net" },
  });
  ids.audience_id = audienceId;

  for (const { body, method, operationId, path } of API_GUIDES.flatMap(({ examples }) => examples)) {
    const withIds = body?.replace(
      /"(audience_id|template_id|id)":"[0-9a-f-]{36}"/g,
      (_, field: string) => `"${field}":"${ids[field === "id" ? "topicId" : field]}"`,
    );
    // Live sends need a verified domain, which the guides cannot assume.
    const key = operationId === "createApiKey" ? undefined : testKey;
    if (operationId === "sendBroadcast") {
      const scheduled = await call("POST", "/api/v1/broadcasts", {
        body: { ...JSON.parse(broadcastBody), scheduled_for: "2099-01-01T00:00:00Z" },
        key,
      });
      ids.broadcastId = scheduled.data.id;
    }
    if (operationId === "createBroadcast") broadcastBody = withIds!;
    const target = path.replace(/\{(\w+)\}/g, (_, name: string) => ids[name]);
    const result = await call(method, target, {
      body: withIds,
      headers: withIds ? { "content-type": "application/json" } : {},
      key,
    });
    if (client.problems.length) client.problems.unshift(`${operationId}: ${withIds ?? target}`);
    if (operationId === "createTemplate") ids.templateId = ids.template_id = result.id;
    if (operationId === "createTopic") ids.topicId = result.data?.id ?? result.id;
    if (operationId === "sendEmail") ids.emailId = result.id;
  }
  expectContract();
});

test("what the spec requires is required, and nothing else", async () => {
  expect(await client.checkRequired()).toBeGreaterThan(20);
  expectContract();
});

test("every documented operation is exercised", () => {
  expect(client.uncovered()).toEqual([]);
  // Each request that names a record was first refused to another organisation.
  expect(client.strangersRefused()).toBeGreaterThan(80);
});

test("generated requests never get a server error or an undocumented answer", async () => {
  // These change how every later request is treated.
  const skipped = ["PATCH /api/v1/providers", "PATCH /api/v1/rate-limits", "POST /api/v1/providers/test"];
  await call("PATCH", "/api/v1/rate-limits", {
    body: { live_limit_per_minute: 50_000, test_limit_per_minute: 100_000 },
  });
  const seed = 20_261_226;
  /** IDs of created records, by the path that creates them. */
  const records = new Map<string, string[]>();
  const recordFor = (path: string) => records.get(path)?.at(-1);
  const fuzzer = createFuzzer({
    definitions: client.schemas,
    seed,
    text(name, pick) {
      const [, kind] = /^(audience|broadcast|contact|domain|segment|template)_id$/.exec(name) ?? [];
      if (kind) return recordFor(`/api/v1/${kind}s`) ?? randomUUID();
      if (name === "id") return pick([...records.values()].flat()) ?? randomUUID();
      if (name === "from") return FROM;
      if (/email|^to$|^cc$|^bcc$|reply_to/.test(name)) return `reader${pick([1, 2, 3, 4, 5])}@example.net`;
      if (/_at$|_for$|^created/.test(name)) {
        return new Date(Date.now() + pick([-1, 1, 20, 90]) * 86_400_000).toISOString();
      }
      if (/url/.test(name)) return pick(["https://hooks.example.com/in", "http://10.0.0.1/"]);
      if (name === "content") return pick(["aGVsbG8=", "not base64!"]);
      if (name === "csv") return pick(["email\nreader1@example.net", "email,name\nx@example.net,X", "a,b"]);
      if (name === "name") return `name ${pick([1, 2, 3, 4, 5, 6, 7, 8, 9])}`;
      return undefined;
    },
  });

  for (let round = 0; round < 8; round += 1) {
    for (const { bodies, method, query, template } of client.operations) {
      if (skipped.includes(`${method} ${template}`)) continue;
      const target = template.replace(/\{[^}]+\}/g, (_, offset: number) => {
        const record = recordFor(template.slice(0, offset - 1));
        return encodeURIComponent(
          record && fuzzer.chance(0.9) ? record : fuzzer.pick([randomUUID(), "x", "a@b.com", "\0", "İ"]),
        );
      });
      const search = new URLSearchParams();
      for (const { name, schema } of query) {
        if (fuzzer.chance(0.5)) search.set(name, String(fuzzer.value(schema, name)));
      }
      const [type] = Object.keys(bodies);
      const body =
        type === "application/json"
          ? JSON.stringify(fuzzer.value(bodies[type].schema ?? {}))
          : type && fuzzer.pick(["email\nreader1@example.net", "email,name\nx,y", "\0", ""]);
      const url = search.size ? `${target}?${search}` : target;
      const found = client.problems.length;
      const result = await call(method, url, {
        body,
        headers: type ? { "content-type": type } : {},
        status: "documented",
      });
      if (client.problems.length > found) {
        client.problems.push(`  from ${method} ${url} ${String(body).slice(0, 400)}`);
      }
      const id = method === "POST" ? (result?.data?.id ?? result?.id) : undefined;
      if (id) records.set(template, [...(records.get(template) ?? []), id]);
    }
    jobs.splice(0);
  }
  // Most kinds of record were created, so later requests had real IDs to use.
  expect(records.size).toBeGreaterThanOrEqual(10);
  expectContract();
});
