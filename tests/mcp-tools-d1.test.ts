import "./support/d1-test-env";
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { installTestDatabase, type LocalDatabase } from "../src/db/local";
import { apiKeys, messages, orgs } from "../src/db/schema";
import { generateApiKey } from "../src/lib/api-key-crypto";
import {
  flushJobDispatches,
  setJobQueueProducer,
  type JobMessage,
} from "../src/lib/job-queue";
import type { MessageEventType } from "../src/lib/message-event-core";
import { recordMessageEvent } from "../src/lib/message-events";
import { handleInboundEmail } from "../worker/inbound-email";
import { runJob } from "../worker/jobs";
import { seedMember, seedOrg } from "./helpers/d1-seed";

/**
 * Calls every MCP tool successfully through the real route, services, and
 * database. The server checks each result against the tool's output schema, so a
 * field the schema does not allow fails here instead of in someone's agent.
 */

setDefaultTimeout(60_000);

const ORIGIN = "https://paperboy.example.com";
const FROM = "Robot <robot@sender.example.com>";
/** Needs a report signed by Amazon; its handler has its own tests. */
const NOT_CALLED = ["paperboy_ingest_outbound_provider_event"];

type Json = Record<string, unknown>;
type Entity = { id: string };
type Domain = Entity & {
  dkimKeys: { dnsName: string; dnsValue: string; status: string }[];
  dnsRecords: { name: string; value: string }[];
  status: string;
};

let local: LocalDatabase;
let attachments: string;
let jobs: JobMessage[];
let key: string;
/** TXT records the stubbed resolver answers with. */
const txtRecords = new Map<string, string>();
const called = new Set<string>();
const previousEnvironment = { ...process.env };
const realFetch = globalThis.fetch;
const secret = () => randomBytes(32).toString("base64");

async function rpc(method: string, params: object): Promise<Json> {
  const { POST } = await import("../src/app/api/mcp/route");
  const response = await POST(
    new Request(`${ORIGIN}/api/mcp`, {
      body: JSON.stringify({ id: 1, jsonrpc: "2.0", method, params }),
      headers: {
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${key}`,
        "content-type": "application/json",
      },
      method: "POST",
    }),
  );
  const text = await response.text();
  const event = text.split("\n").find((line) => line.startsWith("data:"));
  const { error, result } = JSON.parse(event ? event.slice("data:".length) : text);
  if (error) throw new Error(JSON.stringify(error));
  return result;
}

const UUID_VALUE =
  /"[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}"/g;

/**
 * Call a tool that must succeed, and return its structured result. IDs are sent
 * in uppercase, as Swift and SQL Server write them, but stored in lowercase.
 */
async function call<Result = Json>(name: string, args: Json = {}): Promise<Result> {
  const tool = `paperboy_${name}`;
  called.add(tool);
  const sent = JSON.stringify(args).replace(UUID_VALUE, (id) => id.toUpperCase());
  const result = await rpc("tools/call", { arguments: JSON.parse(sent), name: tool });
  if (result.isError) {
    throw new Error(`${tool} ${JSON.stringify(args)}: ${JSON.stringify(result.content)}`);
  }
  expect(result.structuredContent, tool).toBeObject();
  return result.structuredContent as Result;
}

async function runJobs(): Promise<void> {
  for (let round = 0; round < 10; round += 1) {
    await flushJobDispatches();
    const batch = jobs.splice(0);
    if (batch.length === 0) return;
    for (const job of batch) await runJob(job);
  }
}

async function recordEvent(messageId: string, type: MessageEventType, data: Json = {}) {
  if (type === "clicked") {
    await local.db
      .update(messages)
      .set({ clickTrackingEnabled: true })
      .where(eq(messages.id, messageId));
  }
  await recordMessageEvent({ data, messageId, type });
}

beforeAll(async () => {
  attachments = await mkdtemp(join(tmpdir(), "paperboy-mcp-"));
  Object.assign(process.env, {
    PAPERBOY_ATTACHMENT_STORAGE_DRIVER: "local",
    PAPERBOY_ATTACHMENT_STORAGE_PATH: attachments,
    PAPERBOY_CLOUDFLARE_EMAIL_SENDER_DOMAINS: "sender.example.com",
    PAPERBOY_DKIM_ENCRYPTION_KEY: secret(),
    PAPERBOY_OPEN_TRACKING_SIGNING_KEY: secret(),
    PAPERBOY_PUBLIC_URL: ORIGIN,
    PAPERBOY_SHARE_SIGNING_KEY: secret(),
    PAPERBOY_UNSUBSCRIBE_SIGNING_KEY: secret(),
    PAPERBOY_WEBHOOK_ENCRYPTION_KEY: secret(),
  });
  (globalThis as { __PAPERBOY_ENV__?: unknown }).__PAPERBOY_ENV__ = {
    EMAIL: { send: async () => ({ messageId: `<${randomUUID()}@cf.example>` }) },
  };
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(new Request(input, init).url);
    if (url.hostname === "hooks.example.com") return new Response("ok");
    const name = url.searchParams.get("name");
    if (!name) throw new Error(`Unexpected outbound request to ${url.origin}`);
    const isA = ["1", "A"].includes(url.searchParams.get("type") ?? "A");
    const text = txtRecords.get(name);
    const data = isA ? "93.184.216.34" : text && `"${text}"`;
    return Response.json({
      Answer: data ? [{ TTL: 60, data, name, type: isA ? 1 : 16 }] : [],
      Status: 0,
    });
  }) as typeof fetch;

  local = installTestDatabase();
  jobs = [];
  setJobQueueProducer({ send: async (job) => void jobs.push(job) });
  const orgId = await seedOrg(local.db);
  await local.db
    .update(orgs)
    .set({ outboundProvider: "cloudflare-email" })
    .where(eq(orgs.id, orgId));
  const userId = await seedMember(local.db, [orgId], undefined, "owner");
  const generated = generateApiKey("live");
  await local.db.insert(apiKeys).values({
    createdByUserId: userId,
    environment: "live",
    keyHash: generated.keyHash,
    keyId: generated.keyId,
    name: "MCP",
    orgId,
  });
  key = generated.rawKey;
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

test("an empty organisation reads as empty", async () => {
  for (const name of [
    "get_account_context",
    "get_email_metrics",
    "get_open_tracking",
    "get_outbound_providers",
    "get_rate_limits",
    "get_webhook",
    "list_api_keys",
    "list_audiences",
    "list_automations",
    "list_broadcasts",
    "list_capabilities",
    "list_contact_imports",
    "list_contact_properties",
    "list_delivery_statuses",
    "list_domains",
    "list_events",
    "list_invitations",
    "list_logs",
    "list_org_contacts",
    "list_segments",
    "list_suppressions",
    "list_templates",
    "list_topics",
    "list_webhooks",
  ]) {
    await call(name);
  }
});

test("settings, keys, members, and webhook endpoints", async () => {
  await call("update_open_tracking", { enabled: true });
  await call("update_rate_limits", { liveLimitPerMinute: 500, testLimitPerMinute: null });
  await call("update_outbound_providers", { defaultProvider: "cloudflare-email" });
  await call("test_outbound_provider", { provider: "cloudflare-email" });
  const { invitation } = await call<{ invitation: Entity }>("invite_member", {
    email: "invited@example.net",
    role: "admin",
  });
  await call("revoke_invitation", { confirm: true, invitationId: invitation.id });
  expect(await call("list_invitations")).toMatchObject({ invitations: [] });

  const { apiKey } = await call<{ apiKey: Entity }>("create_api_key", {
    expiresAt: "2099-01-01T00:00:00Z",
    name: "Scoped",
    scopes: ["messages.send"],
  });
  await call("get_api_key", { apiKeyId: apiKey.id });
  await call("update_api_key", { apiKeyId: apiKey.id, name: "Renamed", scopes: null });
  await call("revoke_api_key", { apiKeyId: apiKey.id, confirm: true });
  await call("list_api_keys");

  await call("configure_webhook", { url: "https://hooks.example.com/first" });
  await call("get_webhook");
  const { webhook } = await call<{ webhook: Entity }>("create_webhook", {
    enabled: false,
    url: "https://hooks.example.com/second",
  });
  await call("update_webhook", { enabled: true, webhookId: webhook.id });
  await call("delete_webhook", { confirm: true, webhookId: webhook.id });
});

test("a sending domain from creation to key rotation", async () => {
  const publish = ({ dkimKeys, dnsRecords }: Domain) => {
    for (const { name, value } of dnsRecords) txtRecords.set(name, value);
    for (const { dnsName, dnsValue } of dkimKeys) txtRecords.set(dnsName, dnsValue);
  };
  const statuses = ({ dkimKeys }: Domain) => dkimKeys.map(({ status }) => status).toSorted();
  const run = async (tool: string, args: Json) =>
    (await call<{ domain: Domain }>(tool, args)).domain;

  const created = await run("create_domain", { name: "mail.example.com" });
  const domainId = created.id;
  expect((await run("verify_domain", { domainId })).status).toBe("pending");
  publish(created);
  expect((await run("verify_domain", { domainId })).status).toBe("verified");
  await run("setup_domain_dkim", { domainId });
  publish(await run("rotate_domain_dkim", { domainId }));
  expect(statuses(await run("verify_domain", { domainId }))).toEqual(["active", "retiring"]);
  await run("finalize_domain_dkim_rotation", { confirm: true, domainId });
  await call("update_outbound_providers", {
    domainOverrides: [{ domainId, provider: "cloudflare-email" }],
  });
  await call("get_outbound_providers");
  await call("list_domains");
  await call("delete_domain", { confirm: true, domainId });
});

test("mail, its events, and webhook history", async () => {
  const sent = await call<Entity>("send_email", {
    attachments: [
      { content: Buffer.from("hello").toString("base64"), filename: "hello.txt" },
      {
        content: Buffer.from("logo").toString("base64"),
        content_id: "logo",
        content_type: "image/png",
        filename: "logo.png",
      },
    ],
    bcc: "audit@example.net",
    cc: ["Doe Sam <sam@example.net>"],
    from: FROM,
    headers: { "X-Campaign": "welcome" },
    html: '<p>Hello <a href="https://example.com/a">there</a><img src="cid:logo"></p>',
    idempotencyKey: "welcome-1",
    reply_to: "help@example.com",
    subject: "Hello",
    tags: [{ name: "campaign", value: "welcome" }],
    text: "Hello",
    to: ["Ann <ann@example.net>"],
  });
  const messageId = sent.id;
  await runJobs();
  await recordEvent(messageId, "opened");
  await recordEvent(messageId, "clicked", { url: "https://example.com/a" });
  await recordEvent(messageId, "complained");
  await recordEvent(messageId, "bounced", { bounce_type: "transient" });
  await call("send_email", {
    from: FROM,
    scheduled_at: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
    subject: "Later",
    text: "Later",
    to: "ann@example.net",
  });
  await call("send_email_batch", {
    emails: [
      { from: FROM, subject: "One", text: "One", to: "one@example.net" },
      { from: FROM, html: "<p>Two</p>", subject: "Two", to: "two@example.net" },
    ],
  });
  await runJobs();

  await call("list_delivery_statuses", { limit: 10 });
  await call("get_delivery_status", { messageId });
  const { events } = await call<{ events: unknown[] }>("list_message_events", { messageId });
  expect(events.length).toBeGreaterThanOrEqual(6);
  await call("share_email", { expiresIn: "1h", messageId });
  const files = await call<{ attachments: Entity[] }>("list_email_attachments", { messageId });
  expect(files.attachments).toHaveLength(2);
  await call("get_email_attachment", { attachmentId: files.attachments[0].id, messageId });
  await call("get_email_metrics", { dimensions: "period,domain", timezone: "Australia/Sydney" });
  await call("get_email_metrics", { dimensions: "email", emailId: messageId });

  const report = await readFile(
    new URL("./fixtures/feedback/hard-bounce.eml", import.meta.url),
    "utf8",
  );
  await call("ingest_feedback", {
    rawReportBase64: Buffer.from(
      report
        .replaceAll("11111111-1111-4111-8111-111111111111", messageId)
        .replaceAll("hard-bounce@example.net", "ann@example.net"),
    ).toString("base64"),
  });

  const { webhooks } = await call<{ webhooks: Entity[] }>("list_webhooks");
  const webhookId = webhooks[0].id;
  await runJobs();
  const history = await call<{ events: Entity[] }>("list_webhook_events", { webhookId });
  const eventId = history.events[0].id;
  await call("get_webhook_event", { eventId, webhookId });
  await call("list_webhook_event_attempts", { eventId, webhookId });
  await call("replay_webhook_event", { eventId, webhookId });
});

/** Mail as Cloudflare hands it to the Worker. */
async function receive(lines: string[], to = "help@sender.example.com") {
  const bytes = new TextEncoder().encode(lines.join("\r\n"));
  await handleInboundEmail({
    from: "ann@example.net",
    headers: new Headers(),
    raw: new Response(bytes).body,
    rawSize: bytes.byteLength,
    setReject: (reason: string) => {
      throw new Error(reason);
    },
    to,
  } as never);
}

test("a customer's email is read and answered in the same conversation", async () => {
  const picture = Buffer.from("a picture").toString("base64");
  await receive([
    "From: Contact form <noreply@shop.example>", "Reply-To: Carol <carol@example.net>",
    "To: help@sender.example.com", "Subject: My order",
    "Message-ID: <order-1@example.net>", 'Content-Type: multipart/mixed; boundary="b"', "",
    "--b", "Content-Type: text/html; charset=utf-8", "", "<p>Where is it?</p><p>Thanks, <b>Carol</b></p>",
    "--b", 'Content-Type: image/png; name="box.png"', "Content-Transfer-Encoding: base64",
    'Content-Disposition: attachment; filename="box.png"', "", picture, "--b--", "",
  ]);
  await receive([
    "From: bob@example.net", "To: help@sender.example.com", "Subject: Long",
    "Message-ID: <long@example.net>", "Content-Type: text/plain; charset=utf-8", "", `${"x".repeat(99_999)}😀 the end`,
  ]);

  type Received = Entity & { attachmentCount: number; from: string; messageId: string; replyTo: string[]; subject: string };
  const { emails: [newest] } = await call<{ emails: Received[] }>("list_received_emails", { limit: 1 });
  expect(newest).toMatchObject({ replyTo: [], subject: "Long" });
  const { emails: [order] } = await call<{ emails: Received[] }>("list_received_emails", { after: newest.id, limit: 1 });
  expect(order).toMatchObject({ attachmentCount: 1, messageId: "order-1@example.net", subject: "My order" });
  expect(order).toMatchObject({ addressesLeftOut: 0, replyTo: ["Carol <carol@example.net>"] });
  expect(JSON.stringify(order)).not.toContain("Where is it");

  const read = (args: Json) => call<{ email: Json }>("get_received_email", args);
  const { email } = await read({ receivedEmailId: order.id });
  expect(email).toMatchObject({ text: "Where is it?\n\nThanks, Carol", textTruncated: false });
  expect(email).not.toHaveProperty("html");
  expect((await read({ includeHtml: true, receivedEmailId: order.id })).email.html).toContain("<b>Carol</b>");
  const long = (await read({ receivedEmailId: newest.id })).email;
  // Cut before the character that does not fit, not through it.
  expect(long).toMatchObject({ text: "x".repeat(99_999), textTruncated: true });

  // Nobody can fill an agent's memory with the addresses of one email.
  const crowd = Array.from({ length: 300 }, (_, at) => `c${at}@example.net`);
  await receive([
    "From: eve@example.net", "To: help@sender.example.com", "Subject: Crowd", `Cc: ${crowd.join(",\r\n ")}`,
    `Reply-To: ${crowd.slice(0, 21).join(",\r\n ")}`, "Message-ID: <crowd@example.net>", "", "Hello",
  ]);
  const { emails: [crowded] } = await call<{ emails: Received[] }>("list_received_emails", { limit: 1 });
  expect(crowded).toMatchObject({ addressesLeftOut: 281, cc: crowd.slice(0, 20), replyTo: crowd.slice(0, 20) });
  expect((await read({ receivedEmailId: crowded.id })).email).toMatchObject({ addressesLeftOut: 281, cc: crowd.slice(0, 20) });

  const { attachments: [file] } = await call<{ attachments: (Entity & { downloadUrl: string })[] }>(
    "list_received_email_attachments",
    { receivedEmailId: order.id },
  );
  const { GET } = await import("../src/app/api/v1/attachments/download/route");
  expect(await (await GET(new Request(file.downloadUrl))).text()).toBe("a picture");

  const inReplyTo = `<${order.messageId}>`;
  const reply = await call<Entity>("send_email", {
    from: FROM,
    headers: { "In-Reply-To": inReplyTo, References: inReplyTo },
    subject: `Re: ${order.subject}`,
    text: "It is on its way.",
    // Nobody reads what is sent to From.
    to: order.replyTo,
  });
  await runJobs();
  const [sent] = await local.db.select().from(messages).where(eq(messages.id, reply.id));
  expect(sent).toMatchObject({ headers: { "In-Reply-To": inReplyTo }, status: "sent", to: ["Carol <carol@example.net>"] });
});

test("an agent can attach as much as the tool says", async () => {
  const { id: messageId } = await call<Entity>("send_email", {
    // One character beyond Latin-1, which must arrive as it is.
    attachments: [{ content: randomBytes(9 * 1024 * 1024).toString("base64"), filename: "It’s big 🎉.pdf" }],
    from: FROM,
    subject: "The report you asked for",
    text: "Hi",
    to: "reports@example.net",
  });
  const listed = await call<{ attachments: { filename: string }[] }>("list_email_attachments", { messageId });
  expect(listed.attachments).toMatchObject([{ filename: "It’s big 🎉.pdf" }]);
});

test("templates, audiences, and broadcasts", async () => {
  const { audience } = await call<{ audience: Entity }>("create_audience", { name: "Readers" });
  const audienceId = audience.id;
  await call("get_audience", { audienceId });
  await call("update_audience", { audienceId, name: "Weekly readers" });
  await call("import_contacts", {
    audienceId,
    csv: 'email,name\nada@example.net,"Lovelace, Ada"\nbo@example.net,\ncy@example.net,Cy',
  });
  const { contact } = await call<{ contact: Entity }>("create_contact", {
    audienceId,
    email: "di@example.net",
    name: null,
  });
  const target = { audienceId, contactId: contact.id };
  await call("get_contact", target);
  await call("update_contact", { ...target, name: "Di" });
  await call("list_contacts", { audienceId });
  await call("delete_contact", { ...target, confirm: true });

  const { template } = await call<{ template: Entity }>("create_template", {
    html: '<p>Hi {{name}} <a href="https://example.com/news">News</a></p>',
    name: "News",
    requiredVariables: ["name"],
    subject: "Hi {{name}}",
  });
  const templateId = template.id;
  await call("get_template", { templateId });
  await call("update_template", { templateId, text: "Hi {{name}}" });
  await call("preview_template", { data: { name: "Ada" }, templateId });
  await call("publish_template", { templateId });
  const copy = await call<{ template: Entity }>("duplicate_template", { templateId });
  await call("list_templates");
  await call("delete_template", { confirm: true, templateId: copy.template.id });

  const create = async (scheduledFor?: string) =>
    (
      await call<{ broadcast: Entity }>("create_broadcast", {
        audienceId,
        from: FROM,
        name: "News",
        ...(scheduledFor ? { scheduledFor } : {}),
        templateId,
      })
    ).broadcast.id;
  const broadcastId = await create("2099-01-01T00:00:00Z");
  await call("update_broadcast", {
    broadcastId,
    html: "<p>Hi {{name}}</p>",
    name: "News 1",
    subject: "News for {{name}}",
  });
  await call("send_broadcast", { broadcastId });
  await call("pause_broadcast", { broadcastId });
  await call("resume_broadcast", { broadcastId });
  await runJobs();
  const { recipients } = await call<{ recipients: { messageId: string }[] }>(
    "list_broadcast_recipients",
    { broadcastId },
  );
  expect(recipients).toHaveLength(3);
  await recordEvent(recipients[0].messageId, "clicked", { url: "https://example.com/news" });
  await recordEvent(recipients[1].messageId, "bounced", { bounce_type: "permanent" });
  await call("list_broadcast_recipients", { bounceType: "permanent", broadcastId, type: "bounced" });
  await call("list_broadcast_clicked_links", { broadcastId });
  await call("get_broadcast", { broadcastId });
  const cancelledId = await create("2099-01-01T00:00:00Z");
  await call("cancel_broadcast", { broadcastId: cancelledId, confirm: true });
  await call("list_broadcasts");
  await call("delete_broadcast", { broadcastId: cancelledId, confirm: true });

  await call("import_suppressions", { csv: "email,reason\nbo@example.net,unsubscribed" });
  const { suppression } = await call<{ suppression: Entity }>("create_suppression", {
    email: "never@example.net",
    reason: "manual",
  });
  const suppressionId = suppression.id;
  await call("get_suppression", { suppressionId });
  await call("update_suppression", { reason: "complained", suppressionId });
  await call("list_suppressions", { query: "never" });
  await call("delete_suppression", { confirm: true, suppressionId });
  await call("delete_unsubscribed_contacts", { audienceId, confirm: true });
  await call("list_audiences");
  await call("delete_audience", { audienceId, confirm: true });
});

test("organisation contacts, segments, topics, and properties", async () => {
  const { segment } = await call<{ segment: Entity }>("create_segment", { name: "Trial" });
  const segmentId = segment.id;
  await call("get_segment", { segmentId });
  await call("update_segment", { name: "Trials", segmentId });
  const { topic } = await call<{ topic: Entity }>("create_topic", {
    defaultSubscription: "opt_out",
    description: "Release notes",
    name: "Releases",
    visibility: "public",
  });
  const topicId = topic.id;
  await call("get_topic", { topicId });
  await call("update_topic", { description: null, topicId });
  const { contactProperty } = await call<{ contactProperty: Entity }>("create_contact_property", {
    fallbackValue: 1,
    key: "seats",
    type: "number",
  });
  const propertyId = contactProperty.id;
  await call("get_contact_property", { propertyId });
  await call("update_contact_property", { fallbackValue: 2, propertyId });
  await call("list_contact_properties");

  const { contact } = await call<{ contact: Entity }>("create_org_contact", {
    email: "grace@example.net",
    firstName: "Grace",
    lastName: "Hopper",
    properties: { active: true, plan: "pro", seats: 3 },
    segments: [{ id: segmentId }],
    topics: [{ id: topicId, subscription: "opt_in" }],
  });
  const contactId = contact.id;
  await call("get_org_contact", { contactId: "grace@example.net" });
  await call("update_org_contact", { contactId, unsubscribed: true });
  await call("list_org_contacts", { segmentId });
  await call("list_segments");
  await call("list_topics");
  await call("list_contact_segments", { contactId });
  await call("remove_contact_from_segment", { contactId, segmentId });
  await call("add_contact_to_segment", { contactId, segmentId });
  await call("list_contact_topics", { contactId });
  await call("update_contact_topics", {
    contactId,
    topics: [{ id: topicId, subscription: "opt_out" }],
  });
  const { contactImport } = await call<{ contactImport: Entity }>("create_contact_import", {
    columnMap: { email: "mail", first_name: "given" },
    csv: "mail,given\ngrace@example.net,G\nnew@example.net,New",
    fileName: "people.csv",
    onConflict: "upsert",
    segments: [{ id: segmentId }],
  });
  await call("get_contact_import", { importId: contactImport.id });
  await call("list_contact_imports");
  await call("delete_org_contact", { confirm: true, contactId });
  await call("delete_contact_property", { confirm: true, propertyId });
  await call("delete_topic", { confirm: true, topicId });
  await call("delete_segment", { confirm: true, segmentId });
});

test("events, automations, and request logs", async () => {
  await call("create_event", {
    name: "user.created",
    schema: { plan: "string", seats: "number", since: "date", trial: "boolean" },
  });
  await call("get_event", { identifier: "user.created" });
  await call("update_event", { identifier: "user.created", schema: { plan: "string" } });
  const { automation } = await call<{ automation: Entity }>("create_automation", {
    connections: [{ from: "start", to: "welcome" }],
    name: "Welcome",
    status: "enabled",
    steps: [
      { event: "user.created", id: "start", type: "trigger" },
      { id: "welcome", settings: { delay: [1, null, true] }, type: "send_email" },
    ],
  });
  const automationId = automation.id;
  await call("send_event", {
    email: "ada@example.net",
    event: "user.created",
    payload: { plan: "pro" },
  });
  const { runs } = await call<{ runs: Entity[] }>("list_automation_runs", { automationId });
  expect(runs).toHaveLength(1);
  await call("get_automation_run", { automationId, runId: runs[0].id });
  await call("get_automation", { automationId });
  await call("update_automation", { automationId, name: "Welcome aboard" });
  const copy = await call<{ automation: Entity }>("duplicate_automation", { automationId });
  await call("stop_automation", { automationId });
  await call("list_automations", { status: "disabled" });
  await call("delete_automation", { automationId: copy.automation.id, confirm: true });
  await call("list_events");
  await call("delete_event", { confirm: true, identifier: "user.created" });

  const { GET } = await import("../src/app/api/v1/audiences/route");
  const listed = await GET(
    new Request(`${ORIGIN}/api/v1/audiences`, { headers: { authorization: `Bearer ${key}` } }),
  );
  expect(listed.status).toBe(200);
  await flushJobDispatches();
  const { logs } = await call<{ logs: Entity[] }>("list_logs", { limit: 5 });
  await call("get_log", { logId: logs[0].id });
});

test("a refused call names each field that is wrong", async () => {
  const refusal = async (name: string, args: Json) => {
    const result = await rpc("tools/call", { arguments: args, name: `paperboy_${name}` });
    expect(result.isError, name).toBe(true);
    return (result.content as { text: string }[])[0].text;
  };
  expect(
    await refusal("send_email", {
      from: "nobody",
      scheduled_at: "2099-01-01T00:00:00Z",
      subject: "Hello",
      text: "Hello",
      to: ["ann@example.net", "not an address"],
    }),
  ).toMatch(/^Correct the invalid email fields and try again\.\nfrom: .+\n(.+\n)*to\.1: .+/);
  const { audience } = await call<{ audience: Entity }>("create_audience", { name: "Refusals" });
  const rows = Array.from({ length: 12 }, (_, index) => `broken-${index}`);
  const text = await refusal("import_contacts", {
    audienceId: audience.id,
    csv: ["email", "ada@example.net", ...rows].join("\n"),
  });
  expect(text).toStartWith("csv.rows.3.email: Must be one plain email address.\n");
  expect(text).toEndWith("\n2 more not shown.");
  // The valid scope names are part of the tool's schema.
  const { tools } = (await rpc("tools/list", {})) as {
    tools: { inputSchema: object; name: string }[];
  };
  const createKey = tools.find(({ name }) => name === "paperboy_create_api_key");
  expect(JSON.stringify(createKey?.inputSchema)).toContain('"messages.send"');
});

test("nothing is deleted without saying so twice", async () => {
  type Tool = { annotations: { destructiveHint: boolean }; inputSchema: { required?: string[] }; name: string };
  const { tools } = (await rpc("tools/list", {})) as { tools: Tool[] };
  const irreversible = tools.filter(({ annotations, name }) => annotations.destructiveHint || /_delete_/.test(name));
  expect(irreversible.length).toBeGreaterThan(15);
  expect(
    irreversible.filter(({ inputSchema }) => !inputSchema.required?.includes("confirm")).map(({ name }) => name),
  ).toEqual([]);
});

test("every registered tool was called", async () => {
  const { tools } = (await rpc("tools/list", {})) as { tools: { name: string }[] };
  expect(tools.length).toBeGreaterThan(100);
  expect(tools.map(({ name }) => name).filter((name) => !called.has(name))).toEqual(NOT_CALLED);
});
