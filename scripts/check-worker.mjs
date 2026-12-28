/**
 * Runs the built Worker on workerd with local D1, R2, and Queues and drives the
 * features that only break on the real runtime.
 *
 *   bun run build:vinext && bun run test:worker
 *
 * Bun and Node accept things Workers does not: fetch options workerd throws on,
 * LIKE patterns D1 rejects, batched joins whose columns D1 collapses. Each of
 * those has passed every unit test and would have failed in production.
 */
import assert from "node:assert/strict";
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { SENDER_DOMAIN, startLocalWorker } from "./local-worker.mjs";

const LONG_EMAIL = "accounts-receivable.notifications@billing.example-company.com.au";
const FROM = `Robot <robot@${SENDER_DOMAIN}>`;

const { db, mf, origin: ORIGIN, output, traffic, worker } = await startLocalWorker();
const { amazon, blocked, lookups, mail, webhooks } = traffic;

const passed = [];
async function check(name, run) {
  const started = performance.now();
  await run();
  passed.push(name);
  console.log(`  ok  ${name} (${Math.round(performance.now() - started)} ms)`);
}

try {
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

  /**
   * Let queued work finish, nudging it the way the per-minute cron does. Without
   * the cron it has to start by itself, and not up to a minute later.
   */
  async function settle(done, what, { cron = true } = {}) {
    for (let attempt = 0; attempt < 120; attempt += 1) {
      if (await done()) return;
      if (cron && attempt % 10 === 9) await worker.scheduled({ cron: "* * * * *" });
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    assert.fail(`${what} did not finish: ${output().slice(-600)}`);
  }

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

  await check("password guessing is throttled per client", async () => {
    const attempt = async (client, forwarded = client) =>
      (
        await request("/api/auth/sign-in/email", {
          body: JSON.stringify({ email: "victim@example.com", password: "guess-1234" }),
          headers: {
            "cf-connecting-ip": client,
            "content-type": "application/json",
            origin: ORIGIN,
            "x-forwarded-for": forwarded,
          },
          method: "POST",
        })
      ).status;
    const statuses = [];
    // Changing the address a client can forge must not reset its limit.
    for (let i = 0; i < 6; i += 1) {
      statuses.push(await attempt("203.0.113.9", `198.51.100.${i}, 203.0.113.9`));
    }
    assert.deepEqual(statuses, [401, 401, 401, 429, 429, 429]);
    assert.equal(await attempt("203.0.113.10"), 401, "Another client was throttled");
    const stored = await row("select count(*) as n from auth_rate_limits");
    assert.equal(stored.n, 3, "Expected one sign-up and two sign-in counters");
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
    // Sizes on both sides of what Node keeps in memory shared between buffers.
    const files = [
      { bytes: Buffer.from("hello"), filename: "hello.txt" },
      { bytes: randomBytes(3_000), filename: "small.bin" },
      { bytes: randomBytes(1_500_000), filename: "large.pdf" },
      { bytes: randomBytes(900), content_id: "logo", filename: "logo.png" },
    ];
    const { id } = await api("POST", "/api/v1/emails", {
      attachments: files.map(({ bytes, ...file }) => ({ ...file, content: bytes.toString("base64") })),
      from: FROM,
      html: '<p>Hello</p><img src="cid:logo">',
      subject: "Check",
      to: LONG_EMAIL,
    });
    await settle(
      async () => (await row("select status from messages where id = ?", id)).status === "sent",
      "Delivery",
      { cron: false },
    );
    const sent = await row("select domain_id from messages where id = ?", id);
    assert.equal(sent.domain_id, domainId, "The message lost its sending domain");
    await settle(
      async () =>
        (await row("select count(*) as n from webhook_deliveries where status <> 'delivered'"))
          .n === 0 && webhooks.length > 0,
      "Webhook delivery",
      { cron: false },
    );
    const [{ body, headers }] = webhooks;
    const signed = `${headers.get("webhook-id")}.${headers.get("webhook-timestamp")}.${body}`;
    const expected = createHmac("sha256", Buffer.from(signingSecret.slice(6), "base64"))
      .update(signed)
      .digest("base64");
    assert.equal(headers.get("webhook-signature"), `v1,${expected}`);
    assert.ok(lookups.includes("A hooks.example.com"), "The destination was not resolved");

    // The local mail binding answers before it has logged what it was given.
    await settle(() => mail.length > 0, "The local mail log", { cron: false });
    const handedOver = [...mail.join("\n").matchAll(/Attachment \((\w+)\): (\S+) -> (.+)/g)];
    assert.deepEqual(
      handedOver.map(([, disposition, filename]) => [disposition, filename]),
      files.map(({ content_id: inline, filename }) => [inline ? "inline" : "attachment", filename]),
    );
    for (const [index, [, , filename, path]] of handedOver.entries()) {
      assert.ok(readFileSync(path).equals(files[index].bytes), `${filename} was changed on the way`);
    }

    const { data } = await api("GET", `/api/v1/emails/${id}/attachments`);
    const { download_url } = await api("GET", `/api/v1/emails/${id}/attachments/${data[0].id}`);
    const { pathname, search } = new URL(download_url);
    assert.equal(await (await request(pathname + search)).text(), "hello");
  });

  await check("an agent can send a file of 9 MiB", async () => {
    const bytes = randomBytes(9 * 1024 * 1024);
    const { id } = await tool("paperboy_send_email", {
      attachments: [{ content: bytes.toString("base64"), filename: "It’s big.pdf" }],
      from: FROM,
      subject: "The report you asked for 🎉",
      text: "Attached.",
      to: "reports@example.net",
    });
    await settle(async () => (await row("select status from messages where id = ?", id)).status === "sent", "The big email");
    const { data } = await api("GET", `/api/v1/emails/${id}/attachments`);
    assert.deepEqual(data.map(({ filename }) => filename), ["It’s big.pdf"]);
    const { pathname, search } = new URL(data[0].download_url);
    const kept = Buffer.from(await (await request(pathname + search)).arrayBuffer());
    assert.ok(kept.equals(bytes), "The file was changed on the way");
  });

  await check("a 250-recipient broadcast sends once each, can be left in one click, and handles a bounce", async () => {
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

    // The button Gmail and Yahoo show for bulk mail (RFC 8058).
    const [first, second] = await rows(
      `select id, headers, "to" from messages where tags like '%broadcast_id%' limit 2`,
    );
    const leave = async ({ headers }, change = (link) => link) => {
      const link = new URL(change(JSON.parse(headers)["List-Unsubscribe"].slice(1, -1)));
      const response = await request(link.pathname + link.search, {
        body: "List-Unsubscribe=One-Click",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        method: "POST",
      });
      return response.status;
    };
    const suppressed = async ({ to }) =>
      (await row("select reason from email_suppressions where email = ?", JSON.parse(to)[0]))
        ?.reason;
    assert.equal(await leave(first, (link) => link.replace(/.{4}$/, "AAAA")), 404);
    assert.equal(await suppressed(first), undefined);
    assert.equal(await leave(first), 200);
    assert.equal(await suppressed(first), "unsubscribed");
    // What a Queues subscription to Email Service events delivers after a bounce.
    let bouncedMail;
    await settle(async () => {
      bouncedMail = await row(
        // Somebody else, as a bounce outranks an opt-out in the suppression list.
        `select provider_message_id, "to" from messages where tags like '%broadcast_id%' and status = 'sent' and id not in (?, ?) limit 1`,
        first.id,
        second.id,
      );
      return bouncedMail;
    }, "Broadcast delivery");
    const [recipient] = JSON.parse(bouncedMail.to);
    await (await mf.getQueueProducer("JOBS")).send({
      metadata: { eventSchemaVersion: 1, eventTimestamp: new Date().toISOString() },
      payload: {
        bounce: { classification: "permanent_failure", type: "hard" },
        eventId: randomUUID(),
        messageId: bouncedMail.provider_message_id,
        recipient,
      },
      source: { domain: SENDER_DOMAIN, type: "email.sending" },
      type: "cf.email.sending.message.bounced",
    });
    await settle(
      async () =>
        (await row("select reason from email_suppressions where email = ?", recipient))?.reason ===
        "bounced",
      "Bounce handling",
    );
    // Old mail must keep working after a tidy-up.
    await api("DELETE", `/api/v1/audiences/${audience.id}`);
    assert.equal(await leave(second), 200);
    assert.equal(await suppressed(second), "unsubscribed");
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

  await check("a received attachment downloads unchanged", async () => {
    const bytes = randomBytes(1_200_000);
    const response = await request(
      `/cdn-cgi/local/email?from=ann@example.net&to=in@${SENDER_DOMAIN}`,
      {
        body: [
          "From: ann@example.net",
          `To: in@${SENDER_DOMAIN}`,
          "Subject: Photo",
          "Message-ID: <photo@example.net>",
          "MIME-Version: 1.0",
          'Content-Type: multipart/mixed; boundary="part"',
          "",
          "--part",
          "Content-Type: text/plain",
          "",
          "Attached.",
          "--part",
          'Content-Type: image/jpeg; name="photo.jpg"',
          "Content-Transfer-Encoding: base64",
          'Content-Disposition: attachment; filename="photo.jpg"',
          "",
          ...bytes.toString("base64").match(/.{1,76}/g),
          "--part--",
          "",
        ].join("\r\n"),
        method: "POST",
      },
    );
    assert.ok(response.ok, (await response.text()).slice(0, 300));
    const { id: emailId } = await row("select id from received_emails where subject = 'Photo'");
    const { data } = await api("GET", `/api/v1/received-emails/${emailId}/attachments`);
    const { pathname, search } = new URL(data[0].download_url);
    // The link the API gives out, and the one in the console.
    for (const path of [
      pathname + search,
      `/app/received/${emailId}/attachments/${data[0].id}`,
    ]) {
      const download = await request(path, { headers: { cookie } });
      const got = Buffer.from(await download.arrayBuffer());
      assert.equal(download.status, 200, `${path}: ${got.subarray(0, 200)}`);
      assert.ok(got.equals(bytes), `${path} changed the attachment`);
    }
  });

  await check("Amazon SES gets each email signed, and is asked for the quota once", async () => {
    await db.prepare("update orgs set outbound_provider = 'aws-ses' where id = ?").bind(orgId).run();
    for (let number = 0; number < 4; number += 1) {
      const { id } = await api("POST", "/api/v1/emails", {
        from: FROM,
        subject: "Through SES",
        text: "Hello",
        to: `ses${number}@example.net`,
      });
      await settle(
        async () => (await row("select status from messages where id = ?", id)).status === "sent",
        "Delivery through Amazon SES",
      );
    }
    const asked = (end) => amazon.filter(({ pathname }) => pathname.endsWith(end)).length;
    assert.equal(asked("/outbound-emails"), 4);
    assert.ok(asked("/account") <= 1 + asked("/identities"), JSON.stringify(amazon.map(({ pathname }) => pathname)));
    assert.ok(amazon.every(({ authorization }) => authorization.startsWith("AWS4-HMAC-SHA256 ")));
    await db.prepare("update orgs set outbound_provider = 'cloudflare-email' where id = ?").bind(orgId).run();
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

  await check("an address on an international domain is one address, and is found", async () => {
    await api("POST", "/api/v1/suppressions", { email: "info@müller.example", reason: "unsubscribed" });
    for (const query of ["müller.example", "info@MÜLLER.example", "xn--mller-kva.example"]) {
      const { data } = await api("GET", `/api/v1/suppressions?query=${encodeURIComponent(query)}`);
      assert.deepEqual(data.map(({ email }) => email), ["info@xn--mller-kva.example"], query);
    }
    // D1 refuses a query more than 100 levels deep, and each letter to fold is one.
    const letters = Array.from({ length: 200 }, (_, n) => String.fromCodePoint(0x400 + n)).join("");
    const { data } = await api("GET", `/api/v1/suppressions?query=${encodeURIComponent(letters)}`);
    assert.deepEqual(data, [], "a search of many different letters");
  });

  const failures = await rows(
    "select last_error_code from messages where last_error_code is not null union all select last_error_code from webhook_deliveries where last_error_code is not null",
  );
  assert.deepEqual(failures, [], "Some jobs recorded an error");
  assert.deepEqual([...new Set(blocked)], [], "The Worker called an unexpected host");
  const errors = output().split("\n").filter((line) => /PaperBoy .*(?:failed|could not)/i.test(line));
  assert.deepEqual(errors, [], "The Worker logged errors");

  await check("the health address follows what is happening", async () => {
    const health = async () => {
      const response = await request("/api/health");
      return [response.status, await response.json()];
    };
    await worker.scheduled({ cron: "* * * * *" });
    assert.deepEqual(await health(), [200, { status: "ok" }]);
    await db.prepare("update job_heartbeats set expires_at = 1").run();
    assert.deepEqual(await health(), [503, { problems: ["jobs"], status: "unavailable" }]);
  });

  // Last, as it breaks the database on purpose.
  await check("a database fault keeps private data out of the logs", async () => {
    const { token } = (await rows("select token from sessions"))[0];
    const before = output().length;
    await db.prepare("alter table sessions rename to sessions_gone").run();
    await request("/app", { headers: { cookie } });
    await settle(() => output().slice(before).includes("no such table: sessions"), "Logging the fault");
    const logged = output().slice(before);
    assert.match(logged, /Failed query/, "Expected the log to say what failed");
    assert.ok(!logged.includes(token), "A session token was logged");
  });
  console.log(`${passed.length} Worker checks passed on workerd.`);
} catch (error) {
  console.error(output().slice(-2_000));
  throw error;
} finally {
  await mf.dispose();
}
