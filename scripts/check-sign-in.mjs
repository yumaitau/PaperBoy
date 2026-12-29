/**
 * Signs in every way the console allows, in Chromium against the built Worker
 * on workerd: password, authenticator code, recovery code, trusted device,
 * passkey, and invitation. A fault here locks people out, and no unit test
 * reaches it.
 *
 *   bun run build:vinext && bun run test:sign-in
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHmac, randomUUID } from "node:crypto";
import { chromium } from "playwright";
import { SENDER_DOMAIN, startLocalWorker } from "./local-worker.mjs";

const { db, mf, origin } = await startLocalWorker({
  port: Number(process.env.PAPERBOY_SIGN_IN_PORT ?? 3492),
});
const EMAIL = "ada@example.com";
let password = "first-password-1";
let browser;
let clients = 0;
let passed = 0;
/** The page in use, so that a failure can say what it showed. */
let latest;

async function check(name, run) {
  await run();
  passed += 1;
  console.log(`  ok  ${name}`);
}

/** A separate device: its own cookies and its own address for rate limits. */
const nextAddress = () => ({ "cf-connecting-ip": `198.51.100.${(clients += 1)}` });
async function device(options = {}) {
  const context = await browser.newContext({ ...options, extraHTTPHeaders: nextAddress() });
  const page = await context.newPage();
  page.setDefaultTimeout(15_000);
  latest = page;
  return page;
}

/** RFC 6238 code for a setup key, both in the groups in which people see them. */
function totp(setupKey) {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  const bits = [...setupKey.replace(/[\s=]/g, "")]
    .map((character) => alphabet.indexOf(character).toString(2).padStart(5, "0"))
    .join("");
  const key = Buffer.from(bits.match(/.{8}/g).map((byte) => parseInt(byte, 2)));
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30_000)));
  const digest = createHmac("sha1", key).update(counter).digest();
  const code = digest.readUInt32BE(digest[19] & 15) & 0x7fffffff;
  return String(code % 1_000_000).padStart(6, "0").replace(/^.{3}/, "$& ");
}

const error = (page) => page.locator(".form-error[role=alert]");
const reaches = (page, path) => page.waitForURL(`${origin}${path}`);

async function signIn(page, path = "/sign-in") {
  await page.goto(`${origin}${path}`);
  await page.fill("#email", EMAIL);
  await page.fill("#password", password);
  await page.locator("form button[type=submit]").click();
}

async function signInToSecondStep(page, path) {
  await signIn(page, path);
  await page.waitForURL(/\/two-factor/);
}

/** Key by key, since only that stops at the length a box allows. */
async function type(page, selector, text) {
  await page.fill(selector, "");
  await page.locator(selector).pressSequentially(text);
}

async function answer(page, code) {
  await type(page, "#two-factor-code", code);
  await page.getByRole("button", { name: "Verify and continue" }).click();
}

async function openSettings(page) {
  // These requests are limited to a few in ten seconds, and this is no human.
  await page.context().setExtraHTTPHeaders(nextAddress());
  await page.goto(`${origin}/app/settings`);
}

try {
  browser = await chromium.launch(
    process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH
      ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH }
      : {},
  );
  const main = await device();
  let codes;
  let setup;

  await check("creating an account opens the console", async () => {
    await main.goto(`${origin}/sign-up`);
    await main.fill("#name", "Ada");
    await main.fill("#email", EMAIL);
    await main.fill("#password", password);
    await main.locator("form button[type=submit]").click();
    await reaches(main, "/app");
  });

  await check("a password never reaches the address on a slow connection", async () => {
    const page = await device();
    let release;
    const scripts = new Promise((resolve) => (release = resolve));
    await page.route(/\.js(?:\?|$)/, async (route) => {
      await scripts;
      await route.continue();
    });
    await page.goto(`${origin}/sign-in`, { waitUntil: "commit" });
    await page.fill("#email", EMAIL);
    await page.fill("#password", password);
    const submit = page.locator("form button[type=submit]");
    assert.equal(await submit.isDisabled(), true, "Submit must wait for scripts");
    await page.locator("#password").press("Enter");
    // Even a browser that sends the form anyway must not use the address.
    assert.equal(await page.locator("form").getAttribute("method"), "post");
    assert.equal(page.url(), `${origin}/sign-in`);
    release();
    await page.waitForLoadState();
    const loads = [];
    page.on("request", (request) => {
      if (request.isNavigationRequest()) loads.push(request.url());
    });
    await submit.click();
    await reaches(page, "/app");
    assert.deepEqual(loads, [`${origin}/app`], "Sign-in must load the console once");
  });

  await check("authenticator setup needs the password and one code", async () => {
    await openSettings(main);
    const start = main.getByRole("button", { name: "Set up authenticator MFA" });
    await main.fill("#mfa-enable-password", "not-the-password");
    await start.click();
    await error(main).waitFor();
    await main.fill("#mfa-enable-password", password);
    await start.click();
    await main.locator(".totp-enrollment summary").click();
    setup = await main.locator(".secret-uri").innerText();
    codes = await main.locator(".backup-codes code").allInnerTexts();
    assert.ok(codes.length >= 8, "Recovery codes must be shown");
    assert.match(setup, /^[A-Z2-7]{4}( [A-Z2-7]{1,4})+$/, "The key to type must be all there is");
    await type(main, "#mfa-confirm-code", totp(setup));
    await main.getByRole("button", { name: "Verify and enable" }).click();
    await main.getByRole("button", { name: "Disable MFA" }).waitFor();
  });

  await check("a code finishes sign-in at the page asked for", async () => {
    const page = await device();
    await signInToSecondStep(page, "/app/logs?status=sent");
    await answer(page, "000000");
    assert.match(await error(page).innerText(), /invalid or expired/);
    await answer(page, totp(setup));
    await reaches(page, "/app/logs?status=sent");
    // The same when the session ends while the console is open.
    await page.context().clearCookies();
    await page.getByRole("link", { name: "Templates" }).first().click();
    await page.waitForURL(`${origin}/sign-in?callbackURL=%2Fapp%2Ftemplates`);
  });

  await check("what somebody has written is still there when their session ended before they sent it", async () => {
    const page = await device();
    await signInToSecondStep(page, "/app/audiences");
    await answer(page, totp(setup));
    await reaches(page, "/app/audiences");
    await page.waitForLoadState("networkidle");
    const name = page.locator("form", { has: page.getByRole("button", { name: "Create audience" }) }).locator("[name=name]");
    await name.fill("Readers of the Sunday edition");
    await page.context().clearCookies();
    await page.getByRole("button", { name: "Create audience" }).click();
    await page.waitForURL(/\/sign-in\?/);
    await page.fill("#email", EMAIL);
    await page.fill("#password", password);
    await page.locator("form button[type=submit]").click();
    await page.waitForURL(/\/two-factor/);
    await answer(page, totp(setup));
    await page.waitForURL(/\/app\/audiences/);
    await page.waitForLoadState("networkidle");
    assert.equal(await name.inputValue(), "Readers of the Sunday edition", "Signing in again lost what was typed");
    await page.getByText("You were signed out before this was sent.").waitFor();
    await page.getByRole("button", { name: "Create audience" }).click();
    await page.waitForURL(/saved=/);
    await page.getByRole("heading", { name: "Readers of the Sunday edition" }).first().waitFor();
  });

  await check("a sign-in that took too long says so, and starts again at the page asked for", async () => {
    const page = await device();
    await signInToSecondStep(page, "/app/templates");
    await db.prepare("update verifications set expires_at = 1").run();
    await answer(page, totp(setup));
    await page.getByRole("heading", { name: "Sign in again" }).waitFor();
    await page.getByRole("link", { name: "Back to sign-in" }).click();
    await page.waitForURL(`${origin}/sign-in?callbackURL=%2Fapp%2Ftemplates`);
  });

  await check("a password alone does not open the console", async () => {
    const page = await device();
    await signInToSecondStep(page);
    await page.goto(`${origin}/app`);
    assert.equal(new URL(page.url()).pathname, "/sign-in");
  });

  await check("choosing a recovery code on a slow connection is not lost", async () => {
    const page = await device();
    await page.route(/\.js$/, async (route) => {
      await new Promise((done) => setTimeout(done, 700));
      await route.continue();
    });
    await page.goto(`${origin}/two-factor`, { waitUntil: "commit" });
    await page.getByRole("button", { name: "Recovery code" }).click();
    await page.getByLabel("Recovery code", { exact: true }).waitFor({ timeout: 5_000 });
  });

  await check("a recovery code works once", async () => {
    for (const reused of [false, true]) {
      const page = await device();
      await signInToSecondStep(page);
      await page.getByRole("button", { name: "Recovery code" }).click();
      await answer(page, codes[0]);
      if (!reused) await reaches(page, "/app");
      else assert.match(await error(page).innerText(), /already been used/);
    }
  });

  await check("a trusted device skips the code", async () => {
    const page = await device();
    await signInToSecondStep(page);
    await page.check("[name=trustDevice]");
    await answer(page, totp(setup));
    await reaches(page, "/app");
    await page.context().request.post(`${origin}/api/auth/sign-out`, {
      data: {},
      headers: { Origin: origin },
    });
    await signIn(page);
    await reaches(page, "/app");
  });

  await check("wrong codes lock the account and say for how long", async () => {
    const page = await device();
    await signInToSecondStep(page);
    for (let attempt = 0; attempt < 6; attempt += 1) {
      // A new address each time, so only the account's own limit applies.
      await page.context().setExtraHTTPHeaders(nextAddress());
      const answered = page.waitForResponse(/two-factor\/verify-totp/);
      await answer(page, "000000");
      await answered;
    }
    await error(page).filter({ hasText: "locked for 15 minutes" }).waitFor();
    await db
      .prepare("update two_factors set locked_until = null, failed_verification_count = 0")
      .run();
  });

  await check("turning the authenticator off needs only the password again", async () => {
    await openSettings(main);
    await main.fill("#mfa-disable-password", password);
    await main.getByRole("button", { name: "Disable MFA" }).click();
    await main.locator("#mfa-enable-password").waitFor();
    const page = await device();
    await signIn(page);
    await reaches(page, "/app");
  });

  await check("a passkey can be added, used, and deleted", async () => {
    const page = await device();
    const session = await page.context().newCDPSession(page);
    await session.send("WebAuthn.enable");
    await session.send("WebAuthn.addVirtualAuthenticator", {
      options: {
        automaticPresenceSimulation: true,
        hasResidentKey: true,
        hasUserVerification: true,
        isUserVerified: true,
        protocol: "ctap2",
        transport: "internal",
      },
    });
    const usePasskey = async () => {
      await page.context().clearCookies();
      await page.goto(`${origin}/sign-in`);
      await page.getByRole("button", { name: "Sign in with a passkey" }).click();
    };
    await signIn(page);
    await reaches(page, "/app");
    await openSettings(page);
    // The library wants a recent sign-in for this, which nobody can guess.
    await db.prepare("update sessions set created_at = created_at - 90000000").run();
    await page.fill("#passkey-name", "Work laptop");
    await page.getByRole("button", { name: "Add passkey" }).click();
    await page.getByText("Sign out and in again").waitFor();
    await db.prepare("update sessions set created_at = created_at + 90000000").run();
    await page.fill("#passkey-name", "Work laptop");
    await page.getByRole("button", { name: "Add passkey" }).click();
    await page.locator(".passkey-list li").waitFor();
    await usePasskey();
    await reaches(page, "/app");
    page.on("dialog", (dialog) => dialog.accept());
    await openSettings(page);
    await page.getByRole("button", { name: "Delete Work laptop" }).click();
    await page.locator(".passkey-empty").waitFor();
    await usePasskey();
    await error(page).waitFor();
  });

  await check("an invited person joins from the email, unless it was withdrawn", async () => {
    const { active_org_id: orgId } = await db
      .prepare("select active_org_id from users where email = ?")
      .bind(EMAIL)
      .first();
    await db.batch([
      db.prepare("update orgs set outbound_provider = 'cloudflare-email' where id = ?").bind(orgId),
      db
        .prepare(
          `insert into domains (id, org_id, name, status, verification_token)
           values (?, ?, ?, 'verified', ?)`,
        )
        .bind(randomUUID(), orgId, SENDER_DOMAIN, randomUUID()),
    ]);
    const invite = async (email) => {
      await main.goto(`${origin}/app/organization`);
      await main.fill("#invite-email", email);
      await main.getByRole("button", { name: "Send invitation" }).click();
      await main.waitForURL(/saved=invitation/);
      const { text } = await db
        .prepare('select text from messages where "to" like ?')
        .bind(`%${email}%`)
        .first();
      const link = new URL(text.match(/https:\S+\/invite\/\S+/)[0]);
      const page = await device();
      await page.goto(`${origin}${link.pathname}`);
      return page;
    };

    const bo = await invite("bo@example.com");
    assert.equal(await bo.locator("#email").inputValue(), "bo@example.com");
    await bo.fill("#name", "Bo");
    await bo.fill("#password", "another-password-1");
    const invitation = bo.url();
    await bo.locator("form button[type=submit]").click();
    await bo.getByRole("button", { name: "Accept invitation" }).waitFor();
    // Faster than the page's scripts, which never come here. The form goes by itself then.
    const quick = await device({ javaScriptEnabled: false, storageState: await bo.context().storageState() });
    await quick.goto(invitation);
    await quick.getByRole("button", { name: "Accept invitation" }).click();
    await reaches(quick, "/app/organization?saved=accepted");

    const cy = await invite("cy@example.com");
    await cy.locator("#password").waitFor();
    const link = cy.url();
    await signIn(cy);
    await reaches(cy, "/app");
    await cy.goto(link);
    await cy.getByRole("heading", { name: "Wrong account" }).waitFor();
    await cy.getByRole("button", { name: "Sign out and continue" }).click();
    await cy.locator("#email").waitFor();
    assert.equal(await cy.locator("#email").inputValue(), "cy@example.com");
    main.once("dialog", (dialog) => dialog.accept());
    await main.goto(`${origin}/app/organization`);
    await main
      .getByRole("button", { name: "Withdraw the invitation to cy@example.com" })
      .click();
    await main.waitForURL(/saved=invitation-withdrawn/);
    await cy.reload();
    await cy.getByRole("heading", { name: /no longer available/ }).waitFor();
  });

  /** The unsubscribe page of a valid link, once `click` has pressed its button. */
  const leaves = async (email, options, click) => {
    const { active_org_id: orgId } = await db.prepare("select active_org_id from users where email = ?").bind(EMAIL).first();
    const make = `import { createUnsubscribeToken } from "./src/lib/unsubscribe-core.ts";
      console.log(createUnsubscribeToken(${JSON.stringify({ contactId: randomUUID(), email, orgId })}));`;
    const { PAPERBOY_UNSUBSCRIBE_SIGNING_KEY } = await mf.getBindings();
    const token = execFileSync("bun", ["-e", make], {
      cwd: new URL("../", import.meta.url),
      encoding: "utf8",
      env: { ...process.env, PAPERBOY_UNSUBSCRIBE_SIGNING_KEY },
    }).trim();
    const reader = await device(options);
    await reader.goto(`${origin}/unsubscribe?token=${encodeURIComponent(token)}`, { waitUntil: "networkidle" });
    await click(reader, reader.getByRole("button", { name: "Unsubscribe me" }));
    await reader.getByText("You have been unsubscribed.").waitFor();
    const kept = await db.prepare("select reason from email_suppressions where email = ?").bind(email).first();
    assert.deepEqual(kept, { reason: "unsubscribed" });
  };
  await check("somebody faster than the page's scripts can still unsubscribe", () =>
    leaves("quick@example.net", { javaScriptEnabled: false }, (_page, button) => button.click()),
  );
  await check("a page that was open during a deploy goes on working", () =>
    leaves("open@example.net", {}, async (page, button) => {
      // A deploy takes away the files of the version before it.
      await page.route("**/_next/static/**", (route) => route.fulfill({ status: 404 }));
      await button.click();
    }),
  );

  await check("a new password signs other devices out", async () => {
    const other = await device();
    await signIn(other);
    await reaches(other, "/app");
    await openSettings(main);
    const next = "second-password-2";
    await main.fill("#password-current", password);
    await main.fill("#password-new", next);
    await main.fill("#password-confirm", next);
    await main.getByRole("button", { name: "Change password" }).click();
    await main.getByRole("status").waitFor();
    await other.goto(`${origin}/app`);
    assert.equal(new URL(other.url()).pathname, "/sign-in");
    await main.goto(`${origin}/app`);
    assert.equal(new URL(main.url()).pathname, "/app");
    await signIn(other);
    assert.match(await error(other).innerText(), /incorrect/);
    password = next;
    await signIn(other);
    await reaches(other, "/app");
  });

  console.log(`${passed} sign-in checks passed on workerd.`);
} catch (failure) {
  if (latest) {
    const shown = await latest.locator("body").innerText({ timeout: 1_000 }).catch(() => "nothing");
    console.error(`Stopped at ${latest.url()}, which showed:\n${shown.slice(0, 1_200)}`);
  }
  throw failure;
} finally {
  await browser?.close();
  await mf.dispose();
}
