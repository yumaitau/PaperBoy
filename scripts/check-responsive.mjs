/**
 * Opens every console page in Chromium at five widths, against the built Worker
 * on workerd, and fails on horizontal overflow, words broken across lines,
 * accessibility problems axe can find, or browser errors. Then checks that a
 * failed email can be sent again, and that a missing page and a failed one both
 * leave the console usable.
 *
 *   bun run build:vinext && bun run test:responsive
 *
 * Set PAPERBOY_SCREENSHOT_DIR to keep full-page screenshots at 390 and 1440px.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import axe from "axe-core";
import { chromium } from "playwright";
import { startLocalWorker } from "./local-worker.mjs";

/** Ordinary words split across two lines, as "Clos" and "e". Runs in the page. */
function brokenWords() {
  const broken = new Set();
  const range = document.createRange();
  const text = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let node = text.nextNode(); node; node = text.nextNode()) {
    // Operation names in the API docs are long enough that some must break.
    if (node.parentElement.closest("script, style, code")) continue;
    for (const word of node.data.matchAll(/(?<!\S)[A-Za-z]{2,14}(?![^\s.,:;])/g)) {
      range.setStart(node, word.index);
      range.setEnd(node, word.index + word[0].length);
      const lines = new Set([...range.getClientRects()].map((line) => Math.round(line.top)));
      if (lines.size > 1) broken.add(word[0]);
    }
  }
  return [...broken];
}

async function accessible(page, where) {
  await page.evaluate(axe.source);
  const problems = await page.evaluate(async () => {
    // The edges of a broadcast's windows are thin, but the corner does the same and is not.
    const { violations } = await window.axe.run({ exclude: [".broadcast-window-resize-e", ".broadcast-window-resize-s"] }, {
      resultTypes: ["violations"],
      runOnly: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa", "best-practice"],
    });
    return violations.map(({ help, nodes }) => `${help}: ${nodes.map((node) => node.target).join(", ")}`);
  });
  assert.deepEqual(problems, [], `${where} has accessibility problems`);
}

const { db, mf, origin: baseURL, output } = await startLocalWorker({
  port: Number(process.env.PAPERBOY_RESPONSIVE_PORT ?? 3491),
});
let browser;
let page;
try {
  browser = await chromium.launch({
    ...(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH
      ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH }
      : {}),
  });
  const context = await browser.newContext();
  const visitor = await context.newPage();
  /** What anybody can open must fit a phone, whatever an email has in it. */
  const visit = async (route) => {
    for (const width of [390, 1440]) {
      await visitor.setViewportSize({ width, height: 900 });
      await visitor.goto(`${baseURL}${route}`);
      await accessible(visitor, route);
      const wider = await visitor.evaluate(() => document.documentElement.scrollWidth - innerWidth);
      assert.ok(wider <= 1, `${route} is ${wider}px wider than a ${width}px screen`);
    }
  };
  for (const route of [
    "/",
    "/sign-in",
    "/sign-up",
    "/two-factor",
    `/invite/${randomUUID()}`,
    "/share/expired",
    "/unsubscribe",
    "/unsubscribe?status=done",
    "/unsubscribe?status=error",
  ]) {
    await visit(route);
  }
  const response = await context.request.post(`${baseURL}/api/auth/sign-up/email`, {
    headers: { Origin: baseURL },
    data: {
      name: "Responsive layout review",
      email: `layout-${randomUUID()}@example.test`,
      password: randomUUID(),
    },
  });
  assert.equal(response.status(), 200, "Test account signup failed");
  page = await context.newPage();
  const errors = [];
  context.on("weberror", (event) => errors.push(event.error().message));
  // Our own scripts must all be allowed. A library tries out eval, and copes without.
  await context.exposeFunction("noteRefusal", (refused) => errors.push(refused));
  await context.addInitScript(() =>
    document.addEventListener("securitypolicyviolation", ({ blockedURI, effectiveDirective }) => {
      if (window === top && blockedURI !== "eval") window.noteRefusal(`${effectiveDirective} refused ${blockedURI}`);
    }),
  );
  // PaperBoy is self-hosted: opening it must not tell anyone else.
  const elsewhere = new Set();
  const noteRequest = (request) => {
    const { origin, protocol } = new URL(request.url());
    if (protocol.startsWith("http") && origin !== baseURL) elsewhere.add(request.url());
  };
  context.on("requestfinished", noteRequest);
  context.on("requestfailed", (request) => {
    // "csp" is the browser refusing to send it, which is the point.
    if (request.failure()?.errorText !== "csp") noteRequest(request);
  });

  // Populate a real detail view, including an unbroken name that stresses grids.
  await page.goto(`${baseURL}/app/audiences`);
  await page.locator("#audience-name").fill(`WeeklyReaders${"x".repeat(80)}`);
  await page.getByRole("button", { name: "Create audience", exact: true }).click();
  await page.waitForURL(/saved=/);
  assert.equal(await page.getByRole("status").count(), 1);
  // An address longer than its column stresses the editable contact table.
  await page.locator("#contact-email").fill(`${"reader".repeat(8)}@example.com`);
  await page.locator(".contact-create-form button[type=submit]").click();
  await page.locator(".contact-table input[type=email]").waitFor();
  const plainInputs = await page.locator("input:not([type])").evaluateAll((elements) =>
    elements.map((element) => getComputedStyle(element).borderTopWidth),
  );
  assert.ok(plainInputs.length > 0, "Populated audience must include plain text inputs");
  assert.ok(plainInputs.every((width) => parseFloat(width) > 0), "Text inputs need visible borders");

  // A refused form must come back with what was typed, and an accepted one empty.
  // The editor's own buttons only work once its scripts have loaded.
  await page.goto(`${baseURL}/app/templates`, { waitUntil: "networkidle" });
  const form = page.locator("form.template-form").first();
  const submitTemplate = async (name) => {
    await form.locator("[name=name]").fill(name);
    await form.locator("[name=subject]").fill("Hello");
    await form.getByRole("button", { name: "HTML", exact: true }).click();
    await form.locator("#template-html").fill("<p>Hello</p>");
    await form.locator("[name=text]").fill("Hello there");
    await form.locator("button[type=submit]").click();
  };
  const startsEmpty = async () => {
    await page.waitForFunction(() => !document.querySelector("form.template-form [name=subject]")?.value);
    await page.waitForTimeout(300);
    assert.equal(await form.locator("[name=html]").inputValue(), "", "The next template starts with the last one's HTML");
  };
  await submitTemplate("Welcome");
  await page.waitForURL(/saved=/);
  await startsEmpty();
  // The address stays the same this time.
  await submitTemplate("Second");
  await page.getByRole("link", { exact: true, name: "Second" }).waitFor();
  await startsEmpty();
  await submitTemplate("Welcome");
  await page.waitForURL(/error=/);
  await page.waitForFunction(() => document.querySelector("#template-html")?.value);
  for (const [field, value] of Object.entries({
    "#template-html": "<p>Hello</p>",
    "[name=subject]": "Hello",
    "[name=text]": "Hello there",
  })) {
    assert.equal(await form.locator(field).inputValue(), value, `${field} was lost`);
  }
  // It is still not saved, and nor is it after another refusal.
  const closingAsks = () =>
    page.evaluate(() => !window.dispatchEvent(new Event("beforeunload", { cancelable: true })));
  await form.locator("[name=subject]").click();
  assert.equal(await closingAsks(), true, "Closing the tab lost what was refused");
  const refusedAgain = page.waitForResponse((response) => response.request().method() === "POST");
  await form.locator("button[type=submit]").click();
  await (await refusedAgain).finished();
  await page.waitForTimeout(500);
  await form.locator("[name=subject]").click();
  assert.equal(await form.locator("[name=subject]").inputValue(), "Hello", "The second refusal lost the subject");
  assert.equal(await closingAsks(), true, "Closing the tab lost what was refused twice");
  await form.locator("[name=name]").fill("Welcome again");
  await form.locator("button[type=submit]").click();
  await page.waitForURL(/saved=/);
  await startsEmpty();

  // One editor serves every template, so nothing may carry over between them.
  const openTemplate = async (name) => {
    await page.getByRole("link", { exact: true, name }).click();
    await page.locator(".template-card h2", { hasText: new RegExp(`^${name}$`) }).waitFor();
  };
  await openTemplate("Welcome again");
  await page.locator("[id^=template-html-]").fill("<p>Unsaved</p>");
  // A link must not throw away what was typed, unless somebody says so.
  const asked = [];
  const answer = (method) =>
    page.once("dialog", (dialog) => {
      asked.push(dialog.type());
      return dialog[method]();
    });
  for (const leave of [
    () => page.getByRole("link", { exact: true, name: "Preview" }).click(),
    () => page.getByRole("link", { name: "Broadcasts" }).first().click(),
    () => page.getByRole("button", { name: "Duplicate" }).click(),
  ]) {
    answer("dismiss");
    await leave();
    await page.waitForTimeout(300);
    assert.equal(await page.locator("[id^=template-html-]").inputValue(), "<p>Unsaved</p>", "A link lost what was typed");
  }
  assert.equal(await closingAsks(), true, "Closing the tab lost what was typed");
  answer("accept");
  await openTemplate("Welcome");
  assert.deepEqual(asked, ["confirm", "confirm", "confirm", "confirm"]);
  assert.equal(await closingAsks(), false, "Closing the tab asked for nothing");
  // Looking around without a change is no reason to ask, and nor is a saved one.
  const askedForNothing = (dialog) => assert.fail(`Asked for nothing: ${dialog.message()}`);
  page.on("dialog", askedForNothing);
  await page.locator(".template-card [name=subject]").click();
  await openTemplate("Welcome again");
  await openTemplate("Welcome");
  page.off("dialog", askedForNothing);
  assert.equal(await page.locator(".template-card [name=html]").inputValue(), "<p>Hello</p>");
  await page.locator("[id^=template-html-]").fill("<p>Hello {{name}}</p>");
  await page.locator(".template-card [name=name]").fill("Welcome ");
  await page.locator(".template-card").getByRole("button", { name: "Save changes" }).click();
  await page.waitForURL(/saved=updated/);
  await page.waitForTimeout(500);
  assert.equal(await page.locator(".template-card [name=html]").inputValue(), "<p>Hello {{name}}</p>", "Saving brought the old HTML back");
  // What was stored is a little different, without the space, but it is saved.
  await page.locator(".template-card [name=subject]").click();
  assert.equal(await closingAsks(), false, "A saved template asked for nothing");
  // The error of something else on the page says nothing about this form.
  const failed = new URL(page.url());
  failed.searchParams.delete("saved");
  failed.searchParams.set("error", "Something else failed.");
  await page.goto(failed.href, { waitUntil: "networkidle" });
  await page.locator(".template-card [name=subject]").click();
  assert.equal(await closingAsks(), false, "Another form's error asked for nothing");
  // A published one says that saving changes what goes out, and a copy is no part of that.
  await page.getByRole("button", { name: "Publish saved version" }).click();
  await page.waitForURL(/saved=published/);
  await openTemplate("Welcome");
  await page.getByRole("button", { name: "Save and use from now on" }).waitFor();
  if (process.env.PAPERBOY_SCREENSHOT_DIR) {
    await mkdir(process.env.PAPERBOY_SCREENSHOT_DIR, { recursive: true });
    await page.locator(".template-card").screenshot({ path: `${process.env.PAPERBOY_SCREENSHOT_DIR}/template-published.png` });
  }
  await page.getByRole("button", { name: "Duplicate" }).click();
  await page.getByText("This is a copy. Nothing is sent with it until you publish it.").waitFor();
  await page.locator(".template-card h2", { hasText: /^Copy of Welcome$/ }).waitFor();
  await page.getByRole("button", { name: "Save changes" }).waitFor();
  await openTemplate("Welcome");

  // The visual editor comes on the first click. If it cannot, as after a deploy, that
  // must not cost what somebody has written.
  await page.goto(`${baseURL}/app/send`, { waitUntil: "networkidle" });
  await page.locator("#send-html").fill("<p>An hour of work</p>");
  const noScripts = (route) => route.fulfill({ status: 404 });
  await page.route("**/_next/static/**", noScripts);
  await page.getByRole("button", { exact: true, name: "Visual" }).click();
  await page.getByText("The visual editor could not be loaded.").waitFor();
  await page.unroute("**/_next/static/**", noScripts);
  await page.getByRole("button", { exact: true, name: "HTML" }).click();
  assert.equal(await page.locator("#send-html").inputValue(), "<p>An hour of work</p>", "A failed editor lost the HTML");
  await page.goto(`${baseURL}/app/templates`, { waitUntil: "networkidle" });
  await openTemplate("Welcome");

  // Sample data stays, so that a preview can be corrected and tried again.
  await page.locator(".template-card a[href$='/preview']").click();
  await page.waitForURL(/\/preview$/);
  await page.waitForLoadState("networkidle");
  await page.locator("#template-preview-data").fill('{"name":"Ada"}');
  await page.getByRole("button", { name: "Render preview" }).click();
  await page.locator(".template-preview-output details pre", { hasText: "Hello Ada" }).waitFor({ state: "attached" });
  assert.equal(await page.locator("#template-preview-data").inputValue(), '{"name":"Ada"}', "The sample data was lost");

  // A key and a failed email give those pages the rows and buttons they are for.
  await page.goto(`${baseURL}/app/api-keys`);
  await page.locator("#key-name").fill("Order confirmations");
  await page.getByRole("button", { name: "Create API key" }).click();
  await page.getByRole("button", { name: "Revoke" }).waitFor();
  const key = await page.locator("code", { hasText: /^pb_live_[^•]+$/ }).innerText();
  const { active_org_id: orgId } = await db.prepare("select active_org_id from users").first();
  await db
    .prepare(
      `insert into messages (id, org_id, "from", "to", subject, text, environment, delivery_mode, outbound_provider,
         status, attempt_count, failed_at, last_error_code, failure_reason)
       values (?, ?, 'orders@example.com', '["reader@example.net"]', 'Your order', 'On its way.', 'test', 'test-sink',
         'test-sink', 'failed', 5, ?, 'smtp_unavailable', 'The mail server did not answer.')`,
    )
    .bind(randomUUID(), orgId, Date.now())
    .run();

  // Mail that a stolen key has scheduled can be stopped once the key is revoked.
  const stolen = randomUUID();
  const plant = () =>
    db
      .prepare(
        `insert into messages (id, org_id, api_key_id, "from", "to", subject, text, environment, delivery_mode,
           outbound_provider, status, next_attempt_at)
         values (?, ?, ?, 'orders@example.com', '["reader@example.net"]', 'Planted', 'x', 'live', 'live', 'cloudflare-email', 'queued', ?)`,
      )
      .bind(randomUUID(), orgId, stolen, Date.UTC(2090, 0, 1))
      .run();
  await db
    .prepare(
      `insert into api_keys (id, org_id, name, key_id, key_hash, environment, revoked_at)
       values (?, ?, 'Stolen laptop', 'stolen-key-id-01', ?, 'live', 1)`,
    )
    .bind(stolen, orgId, "0".repeat(64))
    .run();
  await plant();
  await page.goto(`${baseURL}/app/api-keys`, { waitUntil: "networkidle" });
  page.once("dialog", (dialog) => dialog.accept());
  await page.getByRole("button", { name: "Cancel waiting emails of Stolen laptop" }).click();
  await page.getByText("1 email of that key will not go out.").waitFor();
  assert.equal(await page.getByRole("button", { name: /^Cancel waiting emails/ }).count(), 0);
  await plant();
  await db
    .prepare(
      `update messages set last_error_code = 'cloudflare_e_daily_limit_exceeded', next_attempt_at = ?
       where status = 'queued'`,
    )
    .bind(Date.now() + 60 * 60_000)
    .run();
  await page.goto(`${baseURL}/app/logs`);
  await page.getByText(/daily limit has been reached. 1 email waits for it/).waitFor();

  // A shared email fits a phone however long its links are.
  const long = `https://example.com/?t=${"x".repeat(400)}`;
  for (const [subject, field, body] of [["Plain", "text", long], [long, "html", `<p>${long}</p>`]]) {
    const id = randomUUID();
    await db
      .prepare(
        `insert into messages (id, org_id, "from", "to", subject, ${field}, environment, delivery_mode, outbound_provider,
           status, sent_at) values (?, ?, 'orders@example.com', '["reader@example.net"]', ?, ?, 'live', 'live',
           'cloudflare-email', 'sent', 1)`,
      )
      .bind(id, orgId, subject, body)
      .run();
    const share = await context.request.post(`${baseURL}/api/v1/emails/${id}/share`, {
      data: { expires_in: "1 hour" },
      headers: { authorization: `Bearer ${key}` },
    });
    await visit(new URL((await share.json()).url).pathname);
  }
  await visitor.close();

  // Whatever gets into a page, only the scripts that came with it run.
  const intruded = await browser.newPage();
  await intruded.route("**/sign-in", async (route) => {
    const response = await route.fetch();
    const body = (await response.text()).replace(
      "<main",
      '<script>window.ran = "script"</script><img src="data:," onerror="window.ran = \'handler\'"><main',
    );
    await route.fulfill({ body, response });
  });
  await intruded.goto(`${baseURL}/sign-in`, { waitUntil: "networkidle" });
  const ran = await intruded.evaluate(async () => {
    for (const change of [{ textContent: "window.ran = 'added'" }, { src: "data:text/javascript,window.ran='loaded'" }]) {
      document.body.append(Object.assign(document.createElement("script"), change));
    }
    await new Promise((done) => setTimeout(done, 300));
    return [document.querySelectorAll("[onerror]").length, window.ran ?? "nothing"];
  });
  assert.deepEqual(ran, [1, "nothing"], "Only the scripts that came with a page may run");
  await intruded.close();

  // An endpoint shows its secret once, and an event it refused can be sent again.
  await page.goto(`${baseURL}/app/webhooks`);
  await page.locator("#webhook-url").fill("https://hooks.example.com/paperboy");
  await page.getByRole("button", { name: "Add endpoint" }).click();
  await page.getByText(/^whsec_\S+$/).waitFor();
  const webhookEvent = (field) =>
    db.prepare(`select ${field} as value from webhook_deliveries where status <> 'queued'`).first();
  await db
    .prepare(
      `insert into received_emails (id, org_id, environment, "from", "to", subject, text, content_sha256)
       values ('5f0e2b0c-6f0e-4c1c-8a51-0d6a4e0f1a11', ?, 'live', 'Ann <ann@example.net>', '["help@example.com"]', 'Hello', 'Hi', ?)`,
    )
    .bind(orgId, "1".repeat(64))
    .run();
  await db
    .prepare(
      `insert into webhook_deliveries (id, org_id, endpoint_id, received_email_id, url, encrypted_secret, body, status,
         attempt_count, last_attempt_at, failed_at, response_status, last_error_code, failure_reason)
       select ?, org_id, id, '5f0e2b0c-6f0e-4c1c-8a51-0d6a4e0f1a11', url, encrypted_secret, '{}', 'failed',
         1, ?2, ?2, 404, 'webhook_http_404', 'Webhook endpoint returned 404.'
       from webhook_endpoints`,
    )
    .bind(randomUUID(), Date.now())
    .run();
  await page.goto(`${baseURL}/app/webhooks`);
  assert.equal(await page.getByText(/whsec_/).count(), 0, "A signing secret is shown only once");
  await page.getByText("Replace signing secret").click();
  await page.getByLabel("I can give my receiver the new secret now").check();
  await page.getByRole("button", { name: "Replace secret" }).click();
  await page.getByText(/^whsec_\S+$/).waitFor();
  await accessible(page, "The replaced signing secret");
  await page.getByRole("link", { name: "Show problems only" }).click();
  // A click while that page is still loading can lose the confirmation below.
  await page.getByRole("heading", { name: "Events with problems" }).waitFor();
  await page.getByText("Webhook endpoint returned 404.").waitFor();
  await page.getByRole("button", { name: "Send again" }).click();
  await page.getByText("The event is on its way again.").waitFor();
  for (let wait = 0; (await webhookEvent("status"))?.value !== "delivered"; wait += 1) {
    assert.ok(wait < 40, "The event was not delivered again");
    await page.waitForTimeout(250);
  }

  // After an outage: a corrected address, and everything that failed sent to it at once.
  const missed = Array.from({ length: 3 }, () => randomUUID());
  await db.batch(
    missed.flatMap((id) => [
      db
        .prepare(
          `insert into received_emails (id, org_id, environment, "from", "to", subject, text, content_sha256)
           values (?, ?, 'live', 'Ann <ann@example.net>', '["help@example.com"]', 'Hello', 'Hi', ?)`,
        )
        .bind(id, orgId, id.replaceAll("-", "").repeat(2)),
      db
        .prepare(
          `insert into webhook_deliveries (id, org_id, endpoint_id, received_email_id, url, encrypted_secret, body, status,
             attempt_count, last_attempt_at, failed_at, response_status, last_error_code, failure_reason)
           select ?1, org_id, id, ?1, url, encrypted_secret, '{}', 'failed', 1, ?2, ?2, 404, 'webhook_http_404',
             'Webhook endpoint returned 404.'
           from webhook_endpoints`,
        )
        .bind(id, Date.now()),
    ]),
  );
  await page.goto(`${baseURL}/app/webhooks`, { waitUntil: "networkidle" });
  await page.getByText("Change address").click();
  const address = page.locator(".webhook-address input[type=url]");
  await address.fill("https://10.0.0.4/paperboy");
  await page.getByRole("button", { name: "Save address" }).click();
  await page.locator(".webhook-address [role=alert]").waitFor();
  assert.equal(await address.inputValue(), "https://10.0.0.4/paperboy", "A refused address stays to be corrected");
  await address.fill("https://hooks.example.com/moved");
  await page.getByRole("button", { name: "Save address" }).click();
  await page.getByText("Events now go to https://hooks.example.com/moved").waitFor();
  page.once("dialog", (dialog) => dialog.accept());
  await page.getByRole("button", { name: "Send all 3 failed events again" }).click();
  await page.getByText("3 events are back in the queue.").waitFor();
  const arrived = () =>
    db
      .prepare("select count(*) as events from webhook_deliveries where status = 'delivered' and url like '%/moved'")
      .first();
  for (let wait = 0; (await arrived()).events < missed.length; wait += 1) {
    assert.ok(wait < 60, "Not every failed event was delivered to the new address");
    await page.waitForTimeout(250);
  }

  // Impatient clicks while the server is thinking must not send a broadcast twice.
  const audienceId = randomUUID();
  const templateId = randomUUID();
  await db.batch([
    db.prepare("insert into audiences (id, org_id, name) values (?, ?, 'Readers')").bind(audienceId, orgId),
    db
      .prepare("insert into contacts (id, org_id, audience_id, email) values (?, ?, ?, 'reader@example.net')")
      .bind(randomUUID(), orgId, audienceId),
    db
      .prepare(
        `insert into email_templates (id, org_id, name, subject, text, status, published_at, published_version)
         values (?, ?, 'Edition', 'Hello', 'Hello', 'published', ?, 1)`,
      )
      .bind(templateId, orgId, Date.now()),
  ]);
  await page.goto(`${baseURL}/app/broadcasts`, { waitUntil: "networkidle" });
  // A time on the screen and "Send now" must never go together.
  const time = page.locator("input[name=scheduledLocal]");
  await time.fill("2090-03-01T09:00");
  assert.ok(await page.getByLabel("Schedule", { exact: true }).isChecked(), "A time does not schedule");
  await page.getByLabel("Send now").check();
  assert.equal(await time.inputValue(), "", "Send now left the time standing");
  await page.locator("#broadcast-name").fill("Once only");
  await page.locator("#broadcast-audience").selectOption(audienceId);
  await page.locator("#broadcast-template").selectOption(templateId);
  await page.locator("#broadcast-from").fill("news@sender.example.com");
  await page.locator("[name=consentConfirmed]").check();
  const slowly = async (route) => {
    if (route.request().method() === "POST") await new Promise((done) => setTimeout(done, 700));
    await route.continue();
  };
  await page.route("**/app/broadcasts*", slowly);
  await page.getByRole("button", { name: "Send or schedule broadcast" }).click({ clickCount: 3, delay: 60 });
  await page.waitForURL(/success=created/);
  await page.unroute("**/app/broadcasts*", slowly);
  const made = await db.prepare("select count(*) as n from broadcasts where name = 'Once only'").first();
  assert.equal(made.n, 1, "Three clicks must make one broadcast");
  // The connection fails once the server has made it. People send it again, and nobody
  // may get it twice.
  const lost = (name) => db.prepare("select count(*) as n from broadcasts where name = ?").bind(name).first();
  const fillIn = async (name) => {
    await page.locator("#broadcast-name").fill(name);
    await page.locator("#broadcast-audience").selectOption(audienceId);
    await page.locator("#broadcast-template").selectOption(templateId);
    await page.locator("#broadcast-from").fill("news@sender.example.com");
    await page.locator("[name=consentConfirmed]").check();
  };
  const loseAnswer = async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    await route.fetch({ maxRedirects: 0 }).catch(() => {});
    await route.abort("connectionreset");
  };
  const send = page.getByRole("button", { name: "Send or schedule broadcast" });
  const errorsBefore = errors.length;
  await fillIn("Answer lost");
  await page.route("**/app/broadcasts*", loseAnswer);
  await send.click();
  await page.getByText("what you had typed comes back").waitFor();
  assert.equal((await lost("Answer lost")).n, 1);
  await page.unroute("**/app/broadcasts*", loseAnswer);
  // What is kept is for whoever wrote it, not for the next person in this tab.
  const { id: writer } = await db.prepare("select id from users").first();
  const keptFor = await page.evaluate(() => Object.keys(sessionStorage).filter((name) => name.startsWith("paperboy:form:")));
  assert.deepEqual(keptFor, [`paperboy:form:${writer}:broadcast`]);
  await page.getByRole("button", { name: "Try again" }).click();
  await page.getByText("so it may have arrived or not. Look for it first.").waitFor();
  assert.equal(await page.locator("#broadcast-name").inputValue(), "Answer lost", "A lost connection lost what was typed");
  await page.locator("[name=consentConfirmed]").check();
  await send.click();
  await page.waitForURL(/success=found/);
  await page.getByText("This had been created the first time you sent it.").waitFor();
  assert.equal((await lost("Answer lost")).n, 1, "Sending again after a lost answer made a second broadcast");
  // The next one is another, although it looks the same.
  await fillIn("Answer lost");
  await send.click();
  await page.waitForFunction(() => document.querySelector("#broadcast-name")?.value === "");
  assert.equal((await lost("Answer lost")).n, 2, "A new broadcast was taken for the last one");
  // The browser reports the lost connection itself.
  errors.splice(errorsBefore);
  const planned = randomUUID();
  await db
    .prepare(
      `insert into broadcasts (id, org_id, name, "from", source_audience_id, source_template_id, template_name, template_subject,
         template_html, template_required_variables, environment, status, scheduled_for)
       values (?, ?, 'Spring edition', 'news@sender.example.com', ?, ?, 'Edition', 'Hello', ?, '[]', 'live', 'scheduled', ?)`,
    )
    .bind(planned, orgId, audienceId, templateId, `<p>News <a href="${long}">${long}</a></p>`, Date.UTC(2090, 2, 1))
    .run();
  // The page refreshes after a test email. That must not cost what was typed, nor
  // hide that somebody else has saved in the meantime.
  await page.goto(`${baseURL}/app/broadcasts/${planned}/preview`, { waitUntil: "networkidle" });
  const subject = page.locator("#broadcast-edit-subject");
  await page.locator("#broadcast-test-to").fill("colleague@example.net");
  await subject.fill("Typed, not saved");
  await db
    .prepare("update broadcasts set template_subject = 'Theirs', updated_at = updated_at + 1000 where id = ?")
    .bind(planned)
    .run();
  await page.getByRole("button", { name: "Test email" }).click();
  await page.locator(".broadcast-test-status", { hasText: "queued" }).waitFor();
  await page.waitForTimeout(500);
  assert.equal(await page.locator("#broadcast-test-to").inputValue(), "colleague@example.net", "The test address was lost");
  assert.equal(await subject.inputValue(), "Typed, not saved", "The refresh threw away what was typed");
  const saveBroadcast = page.getByRole("button", { name: "Save changes" });
  await saveBroadcast.click();
  await page.getByText("Somebody has changed this broadcast").waitFor();
  await page.waitForFunction(() => document.querySelector("#broadcast-edit-subject")?.value === "Typed, not saved");
  await saveBroadcast.click();
  await page.getByText("Scheduled broadcast updated.").waitFor();
  assert.equal(await subject.inputValue(), "Typed, not saved");

  // Whoever joins the audience later is only in it if somebody asks for that.
  const join = (email) =>
    db
      .prepare("insert into contacts (id, org_id, audience_id, email, created_at) values (?, ?, ?, ?, ?)")
      .bind(randomUUID(), orgId, audienceId, email, Date.now() + 60_000)
      .run();
  await join("late@example.net");
  await page.goto(`${baseURL}/app/broadcasts`, { waitUntil: "networkidle" });
  await page.getByText("1 person joined the audience after this was planned and will not get it.").waitFor();
  await page.getByRole("button", { name: "Use the audience as it is now: Spring edition" }).click();
  await page.getByText("The broadcast now goes to everybody who is in its audience.").waitFor();
  assert.equal(await page.getByRole("button", { name: /^Use the audience as it is now/ }).count(), 0, "The change is dealt with");
  const { n: recipients } = await db
    .prepare("select count(*) as n from broadcast_recipients where broadcast_id = ?")
    .bind(planned)
    .first();
  assert.equal(recipients, 2, "Both contacts must be in it");
  // Both sentences stay on the page for the layout checks below.
  await db.batch([
    db
      .prepare("insert into broadcast_recipients (id, broadcast_id, position, email) values (?, ?, 99, 'gone@example.net')")
      .bind(randomUUID(), planned),
    db.prepare("update broadcast_recipients set created_at = 1 where broadcast_id = ?").bind(planned),
  ]);
  await join("later@example.net");
  const orphan = randomUUID();
  await db.batch([
    db
      .prepare(
        `insert into broadcasts (id, org_id, name, "from", template_name, template_subject, template_text, environment, status, scheduled_for)
         values (?, ?, 'Summer edition', 'news@sender.example.com', 'Edition', 'Hello', 'Hello', 'live', 'scheduled', ?)`,
      )
      .bind(orphan, orgId, Date.UTC(2090, 5, 1)),
    db
      .prepare("insert into broadcast_recipients (id, broadcast_id, position, email) values (?, ?, 0, 'gone@example.net')")
      .bind(randomUUID(), orphan),
  ]);
  await page.goto(`${baseURL}/app/broadcasts`, { waitUntil: "networkidle" });
  await page.getByText("It still goes to the 1 person who was in it, unless you cancel it.").waitFor();
  // Nobody planned that one, as after somebody has left. It would never go out.
  page.once("dialog", (dialog) => dialog.accept());
  await page.getByRole("button", { name: "Take over: Summer edition" }).click();
  await page.getByText("The broadcast is under your account now and will go out.").waitFor();
  assert.equal(await page.getByRole("button", { name: "Take over: Summer edition" }).count(), 0);
  await page.getByRole("button", { name: "Take over: Spring edition" }).waitFor();

  // An outage of the provider fails emails that the broadcast has long passed on.
  const failedIssue = randomUUID();
  await db.batch([
    db
      .prepare(
        `insert into broadcasts (id, org_id, name, "from", template_name, template_subject, template_text, environment, status, completed_at)
         values (?, ?, 'Winter edition', 'news@sender.example.com', 'Edition', 'Hello', 'Hello', 'test', 'completed', ?)`,
      )
      .bind(failedIssue, orgId, Date.now()),
    ...["cloudflare_e_recipient_not_allowed", "cloudflare_email_unavailable"].flatMap((code, at) => {
      const [contact, id] = [randomUUID(), randomUUID()];
      return [
        db
          .prepare("insert into contacts (id, org_id, audience_id, email) values (?, ?, ?, ?)")
          .bind(contact, orgId, audienceId, `r${at}@example.net`),
        db
          .prepare(
            `insert into messages (id, org_id, "from", "to", subject, text, environment, delivery_mode, outbound_provider,
               status, attempt_count, failed_at, last_error_code, failure_reason)
             values (?, ?, 'news@sender.example.com', ?, 'Winter', 'News', 'test', 'test-sink', 'test-sink', 'failed', 5, ?, ?, 'No.')`,
          )
          .bind(id, orgId, `["r${at}@example.net"]`, Date.now(), code),
        db
          .prepare(
            `insert into broadcast_recipients (id, broadcast_id, contact_id, position, email, status, message_id, processed_at)
             values (?, ?, ?, ?, ?, 'queued', ?, ?)`,
          )
          .bind(randomUUID(), failedIssue, contact, at, `r${at}@example.net`, id, Date.now()),
      ];
    }),
  ]);
  await page.goto(`${baseURL}/app/broadcasts`, { waitUntil: "networkidle" });
  await page.getByText("2 emails failed after being passed to delivery. For 1 of them").waitFor();
  await accessible(page, "A broadcast with failed emails");
  if (process.env.PAPERBOY_SCREENSHOT_DIR) {
    await mkdir(process.env.PAPERBOY_SCREENSHOT_DIR, { recursive: true });
    await page
      .locator(".broadcast-card", { hasText: "Winter edition" })
      .screenshot({ path: `${process.env.PAPERBOY_SCREENSHOT_DIR}/broadcast-failed.png` });
  }
  page.once("dialog", (dialog) => dialog.accept());
  await page.getByRole("button", { name: "Send 1 email again: Winter edition" }).click();
  await page.getByText("The failed emails are back in the queue").waitFor();
  assert.equal(await page.getByRole("button", { name: /again: Winter edition/ }).count(), 0);
  // What follows counts the failed emails.
  await db.batch([
    db.prepare("delete from messages where subject = 'Winter'"),
    db.prepare("delete from contacts where email in ('r0@example.net', 'r1@example.net')"),
  ]);

  // Somebody who opted out and asks to come back can be subscribed again.
  await db.prepare("update contacts set unsubscribed_at = 1 where email = 'late@example.net'").run();
  await page.goto(`${baseURL}/app/audiences?audience=${audienceId}`, { waitUntil: "networkidle" });
  await page.locator("summary", { hasText: "Subscribe again" }).click();
  await page.getByLabel("late@example.net asked for mail again").check();
  await accessible(page, "Subscribing somebody again");
  if (process.env.PAPERBOY_SCREENSHOT_DIR) {
    await mkdir(process.env.PAPERBOY_SCREENSHOT_DIR, { recursive: true });
    await page.locator(".contact-table").screenshot({ path: `${process.env.PAPERBOY_SCREENSHOT_DIR}/subscribe-again.png` });
  }
  await page.getByRole("button", { name: "Subscribe again" }).click();
  await page.getByText("Contact subscribed again. New broadcasts include them.").waitFor();
  assert.equal(await page.locator("summary", { hasText: "Subscribe again" }).count(), 0);

  // Two people have the list open. The second one to save must not undo what the first did.
  const colleaguesPage = await context.newPage();
  await colleaguesPage.goto(page.url(), { waitUntil: "networkidle" });
  const saveContact = async (from, label, value) => {
    const contact = from.locator(".contact-table tbody tr", { has: from.getByLabel(label) });
    await contact.getByLabel(label).fill(value);
    await contact.getByRole("button", { name: "Save", exact: true }).click();
    await from.getByText("Contact updated.").waitFor();
  };
  await saveContact(page, "Email for late@example.net", "corrected@example.net");
  await saveContact(colleaguesPage, "Name for late@example.net", "Lee Late");
  assert.deepEqual(
    (await db.prepare("select email, name from contacts where name = 'Lee Late' or email = 'corrected@example.net'").all()).results,
    [{ email: "corrected@example.net", name: "Lee Late" }],
  );
  await colleaguesPage.getByRole("button", { name: "Save", exact: true }).last().click();
  await colleaguesPage.getByText("You had not changed that contact, so nothing was saved.").waitFor();
  await colleaguesPage.close();
  await db.prepare("update contacts set email = 'late@example.net', name = null where name = 'Lee Late'").run();

  // A list shows what was saved, so that saving again does not put the old choice back.
  const blocked = `blocked-${randomUUID()}@example.net`;
  await page.goto(`${baseURL}/app/suppressions?query=blocked-`, { waitUntil: "networkidle" });
  await db
    .prepare("insert into email_suppressions (id, org_id, email, reason) values (?, ?, ?, 'manual')")
    .bind(randomUUID(), orgId, blocked)
    .run();
  await page.reload({ waitUntil: "networkidle" });
  const row = page.locator(".suppression-table tbody tr");
  const saveReason = async (reason) => {
    await row.getByRole("combobox").selectOption(reason);
    const saved = page.waitForResponse((response) => response.request().method() === "POST");
    await row.getByRole("button", { name: "Save" }).click();
    await saved;
    await page.waitForURL(/query=blocked-&saved=updated/);
    await page.waitForTimeout(500);
    assert.equal(await row.getByRole("combobox").inputValue(), reason, "The list shows an old reason");
  };
  await saveReason("bounced");
  await saveReason("complained");
  await saveReason("bounced");

  // Click tracking is a form in a table, which only a sending domain brings up.
  await db
    .prepare("insert into domains (id, org_id, name, status, verification_token) values (?, ?, ?, 'verified', ?)")
    .bind(randomUUID(), orgId, "newsletters-and-receipts.mail.example.com", randomUUID())
    .run();
  const colleague = randomUUID();
  await db.batch([
    db
      .prepare("insert into users (id, name, email, email_verified) values (?, 'Robin Featherstonehaugh', ?, 1)")
      .bind(colleague, `robin.featherstonehaugh-${colleague}@example.com`),
    db.prepare("insert into org_members (id, org_id, user_id, role) values (?, ?, ?, 'member')").bind(randomUUID(), orgId, colleague),
  ]);
  await page.goto(`${baseURL}/app/organization`, { waitUntil: "networkidle" });
  // Somebody else's role, twice in a row, as the address stays the same then.
  const changeRole = async (role) => {
    await page.getByRole("combobox", { name: "Role of Robin Featherstonehaugh" }).selectOption(role);
    const saved = page.waitForResponse((response) => response.request().method() === "POST");
    page.once("dialog", (dialog) => dialog.accept());
    await page.getByRole("button", { name: "Change the role of Robin Featherstonehaugh" }).click();
    await saved;
    await page.getByText("Role changed.").waitFor();
    await page.waitForTimeout(500);
    assert.equal(await page.getByRole("combobox", { name: "Role of Robin Featherstonehaugh" }).inputValue(), role, "The list shows an old role");
  };
  await changeRole("owner");
  await changeRole("agency");
  await changeRole("admin");
  const clicks = page.getByRole("row", { name: /newsletters-and-receipts/ });
  await clicks.getByLabel("Track clicks").check();
  await clicks.getByRole("textbox").fill("click.newsletters-and-receipts.mail.example.com");
  await clicks.getByRole("button", { name: "Save" }).click();
  await clicks.getByText("On · click.newsletters-and-receipts.mail.example.com").waitFor();
  // A colleague's page from now, which has the tick, must not bring it back later.
  const oldPage = await context.newPage();
  await oldPage.goto(`${baseURL}/app/organization`, { waitUntil: "networkidle" });
  await clicks.getByLabel("Track clicks").uncheck();
  await clicks.getByRole("button", { name: "Save" }).click();
  await clicks.getByText("Off", { exact: true }).waitFor();
  const oldClicks = oldPage.getByRole("row", { name: /newsletters-and-receipts/ });
  await oldClicks.getByRole("textbox").fill("links.newsletters-and-receipts.mail.example.com");
  await oldClicks.getByRole("button", { name: "Save" }).click();
  await oldPage.getByText("Domain click-tracking setting saved.").waitFor();
  assert.deepEqual(
    await db.prepare("select click_tracking_enabled as enabled, click_tracking_subdomain as address from domains").first(),
    { address: "links.newsletters-and-receipts.mail.example.com", enabled: 0 },
  );
  await oldPage.close();
  await db
    .prepare("update domains set click_tracking_enabled = 1, click_tracking_subdomain = 'click.newsletters-and-receipts.mail.example.com'")
    .run();
  const details = [
    `/app/audiences?audience=${audienceId}`,
    `/app/broadcasts/${planned}/preview`,
    "/app/received/5f0e2b0c-6f0e-4c1c-8a51-0d6a4e0f1a11",
    `/app/templates/${templateId}/preview`,
  ];

  const routes = ["/app", "/app/api-keys", "/app/audiences", "/app/broadcasts", "/app/logs", "/app/organization", "/app/received", "/app/send", "/app/settings", "/app/suppressions", "/app/templates", "/app/webhooks", "/app/docs", ...details];
  let checks = 0;
  if (process.env.PAPERBOY_SCREENSHOT_DIR) await mkdir(process.env.PAPERBOY_SCREENSHOT_DIR, { recursive: true });
  const sweep = async (width) => {
    const page = await context.newPage();
    await page.setViewportSize({ width, height: 900 });
    for (const route of routes) {
      const result = await page.goto(`${baseURL}${route}`);
      assert.equal(result.status(), 200, `${route} at ${width}px`);
      assert.equal(page.url(), `${baseURL}${route}`, `${route} at ${width}px led elsewhere`);
      await page.evaluate(() => document.fonts.ready);
      const size = await page.evaluate(() => ({
        viewport: document.documentElement.clientWidth,
        content: document.documentElement.scrollWidth,
      }));
      assert.ok(size.content <= size.viewport + 1, `${route} at ${width}px overflows: ${JSON.stringify(size)}`);
      assert.deepEqual(await page.evaluate(brokenWords), [], `${route} at ${width}px breaks words`);
      if ([390, 1440].includes(width)) await accessible(page, `${route} at ${width}px`);
      if (process.env.PAPERBOY_SCREENSHOT_DIR && [390, 1440].includes(width)) {
        await page.screenshot({ path: `${process.env.PAPERBOY_SCREENSHOT_DIR}/${route.split(/[/?]/).slice(2).join("-") || "app"}-${width}.png`, fullPage: true });
      }
      checks++;
    }
    await page.close();
  };
  await Promise.all([320, 390, 768, 1024, 1440].map(sweep));
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${baseURL}/app/logs?status=failed`);
  await page.getByRole("row", { name: "Open Your order" }).click();
  await page.getByRole("button", { name: "Send again" }).waitFor();
  assert.deepEqual(await page.evaluate(brokenWords), [], "The email drawer breaks words");
  await accessible(page, "The email drawer");
  for (let press = 0; press < 12; press += 1) {
    await page.keyboard.press("Tab");
    const escaped = await page.evaluate(
      () => document.activeElement !== document.body && !document.activeElement.closest("dialog"),
    );
    assert.ok(!escaped, "Tab must stay in the open drawer");
  }
  await page.keyboard.press("Escape");
  await page.locator("dialog").waitFor({ state: "detached" });
  assert.match(await page.evaluate(() => document.activeElement.ariaLabel ?? ""), /^Open Your order/, "Closing returns focus");
  await page.keyboard.press("Enter");
  await page.getByRole("button", { name: "Send again" }).click();
  // The list is empty now, which must not close the drawer that says so.
  await page.getByText("No messages match these filters.").waitFor();
  await page.getByRole("status").getByText("Queued to send again.").waitFor();

  await page.goto(`${baseURL}/app`);
  await page.getByRole("button", { name: "Open navigation" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.waitFor();
  const padding = await dialog.getByRole("button", { name: "Close navigation" }).evaluate((element) => getComputedStyle(element).paddingTop);
  assert.notEqual(padding, "0px", "Navigation spacing must survive the CSS reset");
  await dialog.getByRole("link", { name: "Templates", exact: true }).click();
  await page.waitForURL("**/app/templates");
  await dialog.waitFor({ state: "hidden" });
  await page.getByRole("button", { name: "Open navigation" }).click();
  await dialog.getByRole("link", { name: "Templates", exact: true }).click();
  await dialog.waitFor({ state: "hidden" });
  assert.deepEqual(errors, [], "Browser runtime errors");

  await page.setViewportSize({ width: 1440, height: 900 });
  const menu = page.locator(".dashboard-sidebar").getByRole("link", { name: "Suppressions" });
  const missing = await page.goto(`${baseURL}/app/broadcasts/${randomUUID()}/preview`);
  assert.equal(missing.status(), 404);
  await page.getByRole("heading", { name: "Not found" }).waitFor();
  await db.prepare("alter table email_suppressions rename to unavailable").run();
  await menu.click();
  await page.getByRole("heading", { name: "This page could not be loaded" }).waitFor();
  await db.prepare("alter table unavailable rename to email_suppressions").run();
  await page.getByRole("button", { name: "Try again" }).click();
  await page.getByRole("heading", { name: "Suppressions" }).first().waitFor();
  assert.equal((await page.goto(`${baseURL}/no-such-page`)).status(), 404);
  await page.getByRole("heading", { name: "Page not found" }).waitFor();
  await page.goto(`${baseURL}/unsubscribe?status=done`, { waitUntil: "networkidle" });

  // Opening mail from a stranger must fetch nothing until pictures are asked for.
  const remote = "https://tracker.example.net";
  const hostile = `<head><link rel="stylesheet" href="${remote}/a.css"><link rel="preconnect" href="${remote}">
    <style>@import "${remote}/b.css"; @font-face { font-family: x; src: url(${remote}/c.woff2) } p { font-family: x; background: url(${remote}/d.png) }</style></head>
    <body background="${remote}/e.png"><p>Hello</p><img src="${remote}/f.gif"><img srcset="${remote}/g.png 2x"><video poster="${remote}/h.png"></video>
    <iframe src="${remote}/i"></iframe><object data="${remote}/j"></object><script src="${remote}/k.js"></script><meta http-equiv="refresh" content="0;url=${remote}/l">
    <a href="${remote}/link">Track my parcel</a></body>`;
  const receivedId = randomUUID();
  await db
    .prepare(
      `insert into received_emails (id, org_id, environment, "from", "to", reply_to, subject, html, content_sha256)
       values (?, ?, 'live', 'Stranger <stranger@example.net>', '["help@example.com"]', '["answers@example.net"]', 'Parcel', ?, ?)`,
    )
    .bind(receivedId, orgId, hostile, "0".repeat(64))
    .run();
  await page.goto(`${baseURL}/app/received?q=stranger`);
  await page.getByRole("link", { name: "Parcel" }).click();
  await page.frameLocator(".received-frame").getByText("Hello").waitFor();
  await page.getByText("answers@example.net").waitFor();
  await page.waitForLoadState("networkidle");
  assert.deepEqual([...elsewhere], [], "Pages must load nothing from other sites");
  await context.route(`${remote}/**`, (route) => route.abort());
  const picture = page.waitForEvent("requestfailed", (request) => request.url() === `${remote}/f.gif`);
  await page.getByRole("link", { name: "Show pictures" }).click();
  await picture;
  await page.getByRole("link", { name: "Hide pictures" }).waitFor();
  await page.getByRole("link", { name: "Back to received mail" }).click();
  await page.waitForURL(`${baseURL}/app/received?q=stranger`);
  assert.ok(!elsewhere.has(`${remote}/k.js`), "Scripts must never load");

  // The overview's choices can be read before any script has run.
  const served = await (await context.request.get(`${baseURL}/app?range=14`)).text();
  assert.match(served, />Last 14 days</);
  assert.match(served, />Daily</);

  // Somebody who may only read is not shown the way to pages that would turn them away.
  await db.prepare("update org_members set role = 'member'").run();
  const offered = new Set();
  for (const width of [390, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto(`${baseURL}/app`);
    const links = await page.locator("a[href^='/app']").evaluateAll((all) => all.map((link) => link.getAttribute("href")));
    for (const link of links) if (!link.includes("/export")) offered.add(link);
    if (process.env.PAPERBOY_SCREENSHOT_DIR) {
      await page.screenshot({ path: `${process.env.PAPERBOY_SCREENSHOT_DIR}/member-${width}.png` });
    }
  }
  assert.ok(offered.size >= 8, `A member is offered only ${[...offered]}`);
  for (const link of offered) {
    await page.goto(`${baseURL}${link}`);
    assert.doesNotMatch(
      await page.locator("main").innerText(),
      /Your role can(?:not| inspect)|can view API key metadata/,
      `${link} turns away the member who was offered it`,
    );
  }
  console.log(`${checks} responsive page checks passed; drawer closes on new and current routes; missing and failed pages keep the menu; a failed email sends again.`);
} catch (error) {
  console.error(output().slice(-2_000));
  if (page) {
    const shown = await page.locator("main").innerText({ timeout: 1_000 }).catch(() => "nothing");
    console.error(`Stopped at ${page.url()}, which showed:\n${shown.slice(0, 1_500)}`);
  }
  throw error;
} finally {
  await browser?.close();
  await mf.dispose();
}
