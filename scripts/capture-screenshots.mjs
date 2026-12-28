/**
 * Captures the README's product tour from the built Worker on workerd, filled
 * with made-up people and mail. Nothing leaves this machine.
 *
 *   bun run build:vinext && node scripts/capture-screenshots.mjs [directory]
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { chromium } from "playwright";
import { SENDER_DOMAIN, startLocalWorker } from "./local-worker.mjs";

const OUT = process.argv[2] ?? "docs/screenshots";
const DAY = 86_400_000;
const FROM = `Harbour Press <news@${SENDER_DOMAIN}>`;
const PEOPLE = [
  "Amelia Hart", "Bo Lindqvist", "Chidi Okafor", "Dana Whitfield", "Freya Sorensen",
  "Grace Tan", "Hiro Nakamura", "Isla McKenzie", "Jamal Reid", "Keiko Mori",
  "Mina Park", "Noah Fischer", "Olive Tran", "Quinn Abbott", "Rosa Delgado", "Tala Haddad",
].map((name) => ({ email: `${name.toLowerCase().replace(" ", ".")}@reader.example`, name }));
const DIGEST = `<table width="100%"><tr><td style="font-family:Georgia,serif;padding:32px;background:#f7f3ea">
<h1 style="margin:0 0 12px">New this week, {{name}}</h1>
<p>Three novels, one cookbook, and a history of the harbour ferries.</p>
<p><a href="https://harbourpress.example/new">See the list</a></p>
<p style="color:#666;font-size:13px">Harbour Press, 12 Quay Street, Sydney</p></td></tr></table>`;

const { db, mf, origin, worker } = await startLocalWorker({ port: 3493 });
let browser;
try {
  browser = await chromium.launch(
    process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH
      ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH }
      : {},
  );
  const context = await browser.newContext({ viewport: { height: 1000, width: 1600 } });
  const signUp = await context.request.post(`${origin}/api/auth/sign-up/email`, {
    data: { email: "priya@harbourpress.example", name: "Priya Nair", password: randomUUID() },
    headers: { Origin: origin },
  });
  assert.equal(signUp.status(), 200);
  const { active_org_id: orgId } = await db.prepare("select active_org_id from users").first();
  await db
    .prepare("update orgs set name = 'Harbour Press', outbound_provider = 'cloudflare-email', live_rate_limit_per_minute = 5000, test_rate_limit_per_minute = 9000")
    .run();
  await db
    .prepare("insert into domains (id, org_id, name, status, verification_token) values (?, ?, ?, 'verified', ?)")
    .bind(randomUUID(), orgId, SENDER_DOMAIN, randomUUID())
    .run();

  // An API key fills the console the way an application would.
  const page = await context.newPage();
  await page.goto(`${origin}/app/api-keys`);
  await page.locator("#key-name").fill("Checkout service");
  await page.getByRole("button", { name: "Create API key" }).click();
  const key = (await page.getByText(/^pb_live_\S+$/).first().innerText()).trim();
  async function api(method, path, body, type = "application/json") {
    const response = await mf.dispatchFetch(`${origin}/api/v1${path}`, {
      body: typeof body === "string" ? body : JSON.stringify(body),
      headers: { authorization: `Bearer ${key}`, "content-type": type },
      method,
    });
    const text = await response.text();
    assert.ok(response.ok, `${method} ${path}: ${response.status} ${text.slice(0, 200)}`);
    return JSON.parse(text);
  }

  const audience = await api("POST", "/audiences", { name: "Weekly digest" });
  await api("POST", "/audiences", { name: "Trade customers" });
  await api("POST", "/audiences", { name: "Event guests" });
  const csv = ["email,name", ...PEOPLE.map(({ email, name }) => `${email},${name}`)].join("\n");
  await api("POST", `/audiences/${audience.id}/contacts/import`, csv, "text/csv");
  await db
    .prepare("update contacts set unsubscribed_at = ? where email in ('bo.lindqvist@reader.example', 'mina.park@reader.example')")
    .bind(Date.now())
    .run();
  const template = await api("POST", "/templates", {
    html: DIGEST,
    name: "Weekly digest",
    subject: "New this week, {{name}}",
    text: "New this week, {{name}}\nhttps://harbourpress.example/new",
  });
  await api("POST", `/templates/${template.id}/publish`, {});
  await api("POST", "/templates", {
    name: "Order receipt",
    required_variables: ["order.number"],
    subject: "Your order {{order.number}}",
    text: "Thanks for your order {{order.number}}.",
  });
  const broadcast = { audience_id: audience.id, from: FROM, template_id: template.id };
  await api("POST", "/broadcasts", { ...broadcast, name: "Weekly digest, December" });
  await api("POST", "/broadcasts", {
    ...broadcast,
    name: "Summer reading list",
    scheduled_for: new Date(Date.now() + 9 * DAY).toISOString(),
  });
  const { id: scheduledId } = await db
    .prepare("select id from broadcasts where status = 'scheduled'")
    .first();
  for (let index = 0; index < 180; index += 1) {
    const { email } = PEOPLE[(index * 5) % PEOPLE.length];
    const subject = [
      `Your order HP-${20_400 + index}`,
      "Your order has shipped",
      `Invoice HP-${3_100 + index}`,
      "Reset your password",
      "Your book is ready to collect",
    ][(index * 3) % 5];
    await api("POST", "/emails", { from: FROM, html: `<p>${subject}</p>`, subject, to: email });
  }
  for (const [email, reason] of [
    ["old.address@reader.example", "bounced"],
    ["please.stop@reader.example", "unsubscribed"],
    ["unhappy@reader.example", "complained"],
    ["blocked@reader.example", "manual"],
  ]) {
    await api("POST", "/suppressions", { email, reason });
  }

  const waiting = () =>
    db.prepare("select count(*) as n from messages where status in ('queued', 'sending')").first("n");
  for (let attempt = 0; (await waiting()) > 0; attempt += 1) {
    assert.ok(attempt < 60, "Mail was not delivered");
    await worker.scheduled({ cron: "* * * * *" });
    await new Promise((resolve) => setTimeout(resolve, 500));
  }

  // Spread the mail over the last month: busy on weekdays, quiet at weekends.
  const { results: sent } = await db.prepare("select id from messages order by created_at, id").all();
  const days = [];
  for (let ago = 0; days.length < sent.length; ago = (ago + 1) % 30) {
    const weekday = new Date(Date.now() - ago * DAY).getUTCDay();
    const wanted = weekday === 0 || weekday === 6 ? 2 : 5 + ((ago * 3) % 4);
    days.push(...Array(wanted).fill(ago));
  }
  for (const [index, { id }] of sent.entries()) {
    const at = Date.now() - days[index] * DAY - (index % 7) * 2_700_000 - 60_000;
    const event = (type, sequence, data = {}) =>
      db
        .prepare("insert into events (id, message_id, type, data, sequence, created_at) values (?, ?, ?, ?, ?, ?)")
        .bind(randomUUID(), id, type, JSON.stringify(data), sequence, at + sequence * 100);
    const roll = (index * 7) % 20;
    await db.batch([
      db.prepare("update messages set created_at = ?, sent_at = ? where id = ?").bind(at, at, id),
      db.prepare("update events set created_at = ? where message_id = ?").bind(at, id),
      ...(roll < 12 ? [event("opened", 50)] : []),
      ...(roll < 5 ? [event("clicked", 51, { url: "https://harbourpress.example/new" })] : []),
      ...(index % 41 === 40 ? [event("bounced", 52, { bounce_type: "permanent" })] : []),
      ...(index % 97 === 96 ? [event("complained", 53)] : []),
    ]);
  }

  await mkdir(OUT, { recursive: true });
  async function capture(name, path, prepare) {
    const response = await page.goto(`${origin}${path}`, { waitUntil: "networkidle" });
    assert.equal(response.status(), 200, path);
    await prepare?.();
    await page.evaluate(() => document.fonts.ready);
    await page.waitForTimeout(400);
    await page.screenshot({ path: join(OUT, `${name}.png`) });
    console.log(`  ${name}`);
  }
  await capture("overview-desktop", "/app?range=30");
  await capture("send-email-desktop", "/app/send");
  await capture("templates-desktop", `/app/templates?template=${template.id}`);
  await capture("delivery-desktop", "/app/logs");
  await capture("audiences-desktop", `/app/audiences?audience=${audience.id}`);
  await capture("audience-unsubscribe-cleanup-desktop", `/app/audiences?audience=${audience.id}`, () =>
    page
      .getByRole("heading", { exact: true, name: "Contacts" })
      .evaluate((heading) => heading.scrollIntoView({ block: "start" })),
  );
  await capture("broadcasts-desktop", "/app/broadcasts");
  await capture("broadcast-preview-desktop", `/app/broadcasts/${scheduledId}/preview`);
  await capture("suppressions-desktop", "/app/suppressions");
  await capture("api-keys-desktop", "/app/api-keys");
  await capture("organization-desktop", "/app/organization");
  await capture("settings-desktop", "/app/settings");
  await page.setViewportSize({ height: 844, width: 390 });
  await capture("overview-mobile", "/app?range=30");
  await capture("navigation-mobile", "/app?range=30", () =>
    page.getByRole("button", { name: "Open navigation" }).click(),
  );
} finally {
  await browser?.close();
  await mf.dispose();
}
