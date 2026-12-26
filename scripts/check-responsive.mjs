/**
 * Opens every console page in Chromium at five widths, against the built Worker
 * on workerd, and fails on horizontal overflow or browser errors. Then checks
 * that a missing page and a failed one both leave the console usable.
 *
 *   bun run build:vinext && bun run test:responsive
 *
 * Set PAPERBOY_SCREENSHOT_DIR to keep full-page screenshots at 390 and 1440px.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { chromium } from "playwright";
import { startLocalWorker } from "./local-worker.mjs";

const { db, mf, origin: baseURL, output } = await startLocalWorker({
  port: Number(process.env.PAPERBOY_RESPONSIVE_PORT ?? 3491),
});
let browser;
try {
  browser = await chromium.launch({
    ...(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH
      ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH }
      : {}),
  });
  const context = await browser.newContext();
  const response = await context.request.post(`${baseURL}/api/auth/sign-up/email`, {
    headers: { Origin: baseURL },
    data: {
      name: "Responsive layout review",
      email: `layout-${randomUUID()}@example.test`,
      password: randomUUID(),
    },
  });
  assert.equal(response.status(), 200, "Test account signup failed");
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  // PaperBoy is self-hosted: opening it must not tell anyone else.
  const elsewhere = new Set();
  context.on("request", (request) => {
    const { origin, protocol } = new URL(request.url());
    if (protocol.startsWith("http") && origin !== baseURL) elsewhere.add(request.url());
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
  await submitTemplate("Welcome");
  await page.waitForURL(/saved=/);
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
  await form.locator("[name=name]").fill("Welcome again");
  await form.locator("button[type=submit]").click();
  await page.waitForURL(/saved=/);
  await page.waitForFunction(() => !document.querySelector("form.template-form [name=subject]")?.value);

  // One editor serves every template, so nothing may carry over between them.
  const openTemplate = async (name) => {
    await page.getByRole("link", { exact: true, name }).click();
    await page.locator(".template-card h2", { hasText: new RegExp(`^${name}$`) }).waitFor();
  };
  await openTemplate("Welcome again");
  await page.locator("[id^=template-html-]").fill("<p>Unsaved</p>");
  await openTemplate("Welcome");
  assert.equal(await page.locator(".template-card [name=html]").inputValue(), "<p>Hello</p>");

  const routes = ["/app", "/app/api-keys", "/app/audiences", "/app/broadcasts", "/app/logs", "/app/organization", "/app/send", "/app/settings", "/app/suppressions", "/app/templates", "/app/docs"];
  let checks = 0;
  if (process.env.PAPERBOY_SCREENSHOT_DIR) await mkdir(process.env.PAPERBOY_SCREENSHOT_DIR, { recursive: true });
  for (const width of [320, 390, 768, 1024, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    for (const route of routes) {
      const result = await page.goto(`${baseURL}${route}`);
      assert.equal(result.status(), 200, `${route} at ${width}px`);
      assert.ok(new URL(page.url()).pathname.startsWith("/app"), "Authentication was lost");
      await page.evaluate(() => document.fonts.ready);
      const size = await page.evaluate(() => ({
        viewport: document.documentElement.clientWidth,
        content: document.documentElement.scrollWidth,
      }));
      assert.ok(size.content <= size.viewport + 1, `${route} at ${width}px overflows: ${JSON.stringify(size)}`);
      if (process.env.PAPERBOY_SCREENSHOT_DIR && [390, 1440].includes(width)) {
        await page.screenshot({ path: `${process.env.PAPERBOY_SCREENSHOT_DIR}/${route.split("/").at(-1)}-${width}.png`, fullPage: true });
      }
      checks++;
    }
  }
  await page.setViewportSize({ width: 390, height: 844 });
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
  assert.deepEqual([...elsewhere], [], "Pages must load nothing from other sites");
  console.log(`${checks} responsive page checks passed; drawer closes on new and current routes; missing and failed pages keep the menu.`);
} catch (error) {
  console.error(output().slice(-2_000));
  throw error;
} finally {
  await browser?.close();
  await mf.dispose();
}
