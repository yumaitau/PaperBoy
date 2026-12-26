import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createServer } from "node:net";
import test from "node:test";
import { simpleParser } from "mailparser";
import {
  configuredBounceAddress,
  createSmtpAdapter,
  smtpTransportOptions,
} from "../src/lib/smtp-adapter.ts";
import { OutboundDeliveryError } from "../src/lib/worker-core.ts";

const fixedNow = new Date("2026-08-23T03:04:05.000Z");

function message(overrides = {}) {
  return {
    attemptCount: 1,
    attachments: [
      {
        content: Buffer.from("private attachment"),
        contentType: "text/plain",
        filename: "edition.txt",
      },
    ],
    deliveryMode: "live",
    environment: "live",
    from: "PaperBoy <News@Example.COM>",
    html: "<p>Private edition</p>",
    id: "11111111-1111-4111-8111-111111111111",
    orgId: "22222222-2222-4222-8222-222222222222",
    provider: "smtp",
    subject: "Morning edition",
    text: "Private edition",
    to: ["Reader@Example.NET"],
    ...overrides,
  };
}

function fakeTransport(overrides = {}) {
  const calls = [];
  let closed = false;
  const client = {
    close() {
      closed = true;
    },
    async sendMail(options) {
      calls.push(options);
      return { accepted: ["reader@example.net"], rejected: [] };
    },
    async verify() {
      return true;
    },
    ...overrides,
  };

  return {
    calls,
    client,
    isClosed: () => closed,
  };
}

test("SMTP configuration requires STARTTLS by default", () => {
  const options = smtpTransportOptions({
    SMTP_URL: "smtp://worker:p%40ss@mail.example.com:2525",
  });

  assert.equal(options.host, "mail.example.com");
  assert.equal(options.port, 2525);
  assert.equal(options.secure, false);
  assert.equal(options.requireTLS, true);
  assert.equal(options.ignoreTLS, false);
  assert.deepEqual(options.auth, { pass: "p@ss", user: "worker" });
  assert.equal(options.connectionTimeout, 30_000);
  assert.equal(options.socketTimeout, 120_000);
  assert.equal("url" in options, false);
});

test("SMTP configuration makes weaker TLS behavior explicit", () => {
  const opportunistic = smtpTransportOptions({
    SMTP_TLS_MODE: "opportunistic",
    SMTP_URL: "smtp://mail.example.com",
  });
  const localDev = smtpTransportOptions({
    SMTP_TLS_MODE: "disabled",
    SMTP_URL: "smtp://127.0.0.1:1025",
  });
  const implicit = smtpTransportOptions({
    SMTP_URL: "smtps://worker:secret@mail.example.com",
  });

  assert.equal(opportunistic.port, 587);
  assert.equal(opportunistic.opportunisticTLS, true);
  assert.equal(opportunistic.requireTLS, false);
  assert.equal(localDev.ignoreTLS, true);
  assert.equal(localDev.requireTLS, false);
  assert.equal(implicit.port, 465);
  assert.equal(implicit.secure, true);
});

test("Cloudflare Email uses authenticated implicit TLS through the SMTP adapter", () => {
  const options = smtpTransportOptions({
    SMTP_URL:
      "smtps://api_token:test-token@smtp.mx.cloudflare.net:465",
  });

  assert.equal(options.host, "smtp.mx.cloudflare.net");
  assert.equal(options.port, 465);
  assert.equal(options.secure, true);
  assert.deepEqual(options.auth, {
    pass: "test-token",
    user: "api_token",
  });
});

test("Cloudflare Email is a first-class provider over the hardened SMTP transport", async () => {
  const fake = fakeTransport({
    async sendMail(options) {
      fake.calls.push(options);
      return {
        accepted: ["reader@example.net"],
        messageId: "cloudflare-message-1",
        rejected: [],
      };
    },
  });
  const adapter = createSmtpAdapter({
    environment: {
      SMTP_URL: "smtps://api_token:test-token@smtp.mx.cloudflare.net:465",
    },
    provider: "cloudflare-email",
    transportFactory: () => fake.client,
  });

  const result = await adapter.send(
    message({ provider: "cloudflare-email" }),
  );
  assert.equal(adapter.provider, "cloudflare-email");
  assert.equal(result.providerMessageId, "cloudflare-message-1");
  assert.equal(fake.calls.length, 1);
});

test("Cloudflare Email maps structured lifecycle events without leaking message data", async () => {
  const fake = fakeTransport();
  const adapter = createSmtpAdapter({
    environment: {
      SMTP_URL: "smtps://api_token:test-token@smtp.mx.cloudflare.net:465",
    },
    provider: "cloudflare-email",
    transportFactory: () => fake.client,
  });
  const providerEvent = JSON.parse(
    await readFile(
      new URL("fixtures/providers/cloudflare-email-event.json", import.meta.url),
      "utf8",
    ),
  );
  const receivedAt = new Date("2026-08-24T01:02:03.000Z");
  const bounce = {
    ...providerEvent,
    payload: {
      ...providerEvent.payload,
      bounce: { classification: "permanent_failure", reason: "550 private reply", type: "hard" },
      delivery: { smtpEnhancedStatusCode: "5.1.1", smtpResponse: "550 private reply" },
    },
    type: "cf.email.sending.message.bounced",
  };
  const events = await adapter.mapEvent({ payload: bounce, receivedAt });

  assert.deepEqual(events, [
    {
      data: {
        bounce_subtype: "permanent_failure",
        bounce_type: "Permanent",
        provider: "cloudflare-email",
        provider_event: "cf.email.sending.message.bounced",
        status: "5.1.1",
      },
      messageId: null,
      occurredAt: new Date(providerEvent.metadata.eventTimestamp),
      providerEventId: providerEvent.payload.eventId,
      providerMessageId: "cloudflare-message-1",
      suppressions: [{ email: "reader@example.net", reason: "bounced" }],
      type: "bounced",
    },
  ]);
  const { data } = events[0];
  assert.doesNotMatch(JSON.stringify(data), /reader@example\.net|Private subject|private reply/);
  // PaperBoy records delivery itself, and later additions must not break the queue.
  for (const type of [providerEvent.type, "toString", "cf.email.sending.message.opened"]) {
    assert.deepEqual(await adapter.mapEvent({ payload: { ...providerEvent, type }, receivedAt }), []);
  }
});

test("Cloudflare Email enforces its 5 MiB SMTP message limit before submission", async () => {
  const fake = fakeTransport();
  const adapter = createSmtpAdapter({
    environment: {
      SMTP_URL: "smtps://api_token:test-token@smtp.mx.cloudflare.net:465",
    },
    provider: "cloudflare-email",
    transportFactory: () => fake.client,
  });

  await assert.rejects(
    adapter.send(
      message({
        attachments: [
          {
            content: Buffer.alloc(4 * 1024 * 1024),
            contentType: "application/octet-stream",
            filename: "large.bin",
          },
        ],
        provider: "cloudflare-email",
      }),
    ),
    (error) =>
      error instanceof OutboundDeliveryError &&
      error.code === "provider_message_too_large" &&
      error.retryable === false,
  );
  assert.equal(fake.calls.length, 0);
});

test("SMTP provider events map recorded DSN bytes into stable PaperBoy events", async () => {
  const adapter = createSmtpAdapter({
    environment: { SMTP_URL: "smtp://mail.example.com" },
    transportFactory: () => fakeTransport().client,
  });
  const raw = await readFile(
    new URL("fixtures/feedback/hard-bounce.eml", import.meta.url),
  );
  const receivedAt = new Date("2026-08-24T01:02:03.000Z");
  const events = await adapter.mapEvent({ payload: raw, receivedAt });

  assert.equal(events.length, 1);
  assert.equal(events[0].type, "bounced");
  assert.equal(
    events[0].messageId,
    "11111111-1111-4111-8111-111111111111",
  );
  assert.equal(events[0].occurredAt.toISOString(), receivedAt.toISOString());
  assert.equal(JSON.stringify(events).includes("hard-bounce@example.net"), false);
});

test("a dedicated bounce address is explicit and normalized", async () => {
  assert.equal(
    configuredBounceAddress({
      PAPERBOY_BOUNCE_ADDRESS: "Bounce@Bounces.Example",
    }),
    "bounce@bounces.example",
  );
  assert.throws(
    () =>
      configuredBounceAddress({
        PAPERBOY_BOUNCE_ADDRESS: "PaperBoy <bounce@example.com>",
      }),
    /one plain email address/,
  );
  assert.throws(
    () =>
      configuredBounceAddress({
        PAPERBOY_BOUNCE_ADDRESS: "bounce\u0000@example.com",
      }),
    /one plain email address/,
  );

  const fake = fakeTransport();
  const adapter = createSmtpAdapter({
    environment: {
      PAPERBOY_BOUNCE_ADDRESS: "bounce@bounces.example",
      SMTP_TLS_MODE: "disabled",
      SMTP_URL: "smtp://127.0.0.1:1025",
    },
    transportFactory: () => fake.client,
  });
  await adapter.send(message());
  assert.equal(fake.calls[0].envelope.from, "bounce@bounces.example");
});

test("SMTP configuration rejects ambiguous or unsafe URLs", () => {
  const invalidEnvironments = [
    {},
    { SMTP_URL: "" },
    { SMTP_URL: " https://mail.example.com" },
    { SMTP_URL: "http://mail.example.com" },
    { SMTP_URL: "smtp://mail.example.com/private" },
    { SMTP_URL: "smtp://mail.example.com?requireTLS=false" },
    { SMTP_URL: "smtp://mail\t.example.com:587" },
    { SMTP_URL: "smtp://mail.example.com:587/\r\n" },
    { SMTP_URL: "smtp://worker@mail.example.com" },
    {
      SMTP_TLS_MODE: "disabled",
      SMTP_URL: "smtps://worker:secret@mail.example.com",
    },
    { SMTP_TLS_MODE: "sometimes", SMTP_URL: "smtp://mail.example.com" },
  ];

  for (const environment of invalidEnvironments) {
    assert.throws(
      () => smtpTransportOptions(environment),
      (error) =>
        error instanceof Error &&
        error.name === "SmtpConfigurationError" &&
        !error.message.includes("secret"),
    );
  }
});

test("SMTP adapter hands one complete MIME message to the configured MTA", async () => {
  const fake = fakeTransport();
  let receivedOptions;
  const adapter = createSmtpAdapter({
    environment: {
      SMTP_TLS_MODE: "disabled",
      SMTP_URL: "smtp://127.0.0.1:1025",
    },
    now: () => fixedNow,
    transportFactory(options) {
      receivedOptions = options;
      return fake.client;
    },
  });

  await adapter.verify();
  await adapter.send(
    message({
      replyTo: ["Acme Corp <reply+abc123@mail.desk.test>"],
    }),
  );
  adapter.close();

  assert.equal(receivedOptions.host, "127.0.0.1");
  assert.equal(fake.calls.length, 1);
  assert.deepEqual(fake.calls[0].envelope, {
    from: "news@example.com",
    to: ["reader@example.net"],
  });
  assert.equal(fake.calls[0].disableFileAccess, true);
  assert.equal(fake.calls[0].disableUrlAccess, true);
  assert.deepEqual(fake.calls[0].dsn, {
    id: "11111111-1111-4111-8111-111111111111",
    notify: ["failure", "delay"],
    return: "headers",
  });

  const parsed = await simpleParser(fake.calls[0].raw);
  assert.equal(parsed.subject, "Morning edition");
  assert.equal(
    parsed.replyTo?.value[0].address,
    "reply+abc123@mail.desk.test",
  );
  assert.equal(parsed.messageId, "<11111111-1111-4111-8111-111111111111@example.com>");
  assert.equal(
    parsed.headers.get("x-paperboy-message-id"),
    "11111111-1111-4111-8111-111111111111",
  );
  assert.equal(parsed.date.toISOString(), fixedNow.toISOString());
  assert.equal(parsed.attachments[0].filename, "edition.txt");
  assert.deepEqual(
    parsed.attachments[0].content,
    Buffer.from("private attachment"),
  );
  assert.equal(fake.isClosed(), true);
});

test("SMTP response classes become safe retry decisions", async () => {
  const cases = [
    {
      expectedCode: "smtp_451",
      failure: { response: "private relay response", responseCode: 451 },
      retryable: true,
    },
    {
      expectedCode: "smtp_550",
      failure: { response: "private recipient response", responseCode: 550 },
      retryable: false,
    },
    {
      expectedCode: "smtp_credentials_rejected",
      failure: { code: "EAUTH", response: "private credential response" },
      retryable: true,
    },
    {
      expectedCode: "smtp_credentials_rejected",
      failure: { code: "EAUTH", response: "private credential response", responseCode: 535 },
      retryable: true,
    },
    {
      expectedCode: "smtp_credentials_rejected",
      failure: { code: "EENVELOPE", response: "private: log in first", responseCode: 530 },
      retryable: true,
    },
    {
      expectedCode: "smtp_configuration_error",
      failure: { code: "EENVELOPE", response: "private envelope response" },
      retryable: false,
    },
    {
      expectedCode: "smtp_connection_error",
      failure: { code: "ECONNRESET", hostname: "private.internal" },
      retryable: true,
    },
  ];

  for (const scenario of cases) {
    const fake = fakeTransport({
      async sendMail() {
        throw scenario.failure;
      },
    });
    const adapter = createSmtpAdapter({
      environment: {
        SMTP_TLS_MODE: "disabled",
        SMTP_URL: "smtp://127.0.0.1:1025",
      },
      transportFactory: () => fake.client,
    });

    await assert.rejects(
      adapter.send(message()),
      (error) =>
        error instanceof OutboundDeliveryError &&
        error.code === scenario.expectedCode &&
        error.retryable === scenario.retryable &&
        !error.reason.includes("private"),
    );
  }
});

test("duplicate To, CC, and BCC addresses succeed through Nodemailer's SMTP transport", async () => {
  const transactions = [];
  const sockets = new Set();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    let buffered = "";
    let recipients = [];
    let data = null;
    socket.setEncoding("utf8");
    socket.write("220 localhost ESMTP\r\n");
    socket.on("data", (chunk) => {
      buffered += chunk;
      let end;
      while ((end = buffered.indexOf("\r\n")) !== -1) {
        const line = buffered.slice(0, end);
        buffered = buffered.slice(end + 2);
        if (data !== null) {
          if (line === ".") {
            transactions.push({ recipients, raw: data.join("\r\n") });
            data = null;
            socket.write("250 queued\r\n");
          } else {
            data.push(line.replace(/^\.\./, "."));
          }
        } else if (line.startsWith("MAIL FROM:")) {
          recipients = [];
          socket.write("250 OK\r\n");
        } else if (line.startsWith("RCPT TO:")) {
          recipients.push(line.match(/<([^>]+)>/)[1]);
          socket.write("250 OK\r\n");
        } else if (line === "DATA") {
          data = [];
          socket.write("354 Send message\r\n");
        } else if (line === "QUIT") {
          socket.end("221 Bye\r\n");
        } else {
          socket.write("250 OK\r\n");
        }
      }
    });
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const adapter = createSmtpAdapter({
    environment: {
      SMTP_TLS_MODE: "disabled",
      SMTP_URL: `smtp://127.0.0.1:${server.address().port}`,
    },
  });
  try {
    for (const recipients of [
      { to: ["Reader@Example.NET", "Same reader <reader@example.net>"] },
      {
        to: ["reader@example.net"],
        cc: ["Copy <Reader@Example.NET>", "copy@example.net"],
        bcc: ["reader@example.net", "hidden@example.net", "hidden@example.net"],
      },
    ]) {
      await adapter.send(message(recipients));
    }
    assert.equal(transactions.length, 2);
    assert.deepEqual(transactions[0].recipients, ["reader@example.net"]);
    assert.deepEqual(transactions[1].recipients, [
      "reader@example.net", "copy@example.net", "hidden@example.net",
    ]);
    const parsed = await simpleParser(transactions[1].raw);
    assert.deepEqual(parsed.to.value.map(({ address }) => address), ["reader@example.net"]);
    assert.deepEqual(parsed.cc.value.map(({ address }) => address.toLowerCase()),
      ["reader@example.net", "copy@example.net"]);
    assert.equal(parsed.bcc, undefined);
    assert.equal(parsed.headers.has("bcc"), false);
    assert.doesNotMatch(transactions[1].raw, /^Bcc:/im);
    assert.doesNotMatch(transactions[1].raw, /hidden@example\.net/i);
  } finally {
    adapter.close();
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("partial SMTP acceptance is permanent to avoid duplicate recipients", async () => {
  const fake = fakeTransport({
    async sendMail() {
      return {
        accepted: ["first@example.net"],
        rejected: ["second@example.net"],
      };
    },
  });
  const adapter = createSmtpAdapter({
    environment: {
      SMTP_TLS_MODE: "disabled",
      SMTP_URL: "smtp://127.0.0.1:1025",
    },
    transportFactory: () => fake.client,
  });

  await assert.rejects(
    adapter.send(
      message({ to: ["first@example.net", "first@example.net", "second@example.net"] }),
    ),
    (error) =>
      error instanceof OutboundDeliveryError &&
      error.code === "smtp_recipient_rejected" &&
      error.retryable === false,
  );
});

test("SMTP adapter rejects test-sink messages", async () => {
  const fake = fakeTransport();
  const adapter = createSmtpAdapter({
    environment: { SMTP_URL: "smtp://mail.example.com" },
    transportFactory: () => fake.client,
  });

  await assert.rejects(
    adapter.send(
      message({
        deliveryMode: "test-sink",
        environment: "test",
        provider: "test-sink",
      }),
    ),
    (error) =>
      error instanceof OutboundDeliveryError &&
      error.code === "adapter_mode_mismatch" &&
      error.retryable === false,
  );
  await assert.rejects(
    adapter.send(message({ bcc: [], cc: [], to: [] })),
    (error) =>
      error instanceof OutboundDeliveryError &&
      error.code === "invalid_envelope" &&
      error.retryable === false,
  );
  assert.equal(fake.calls.length, 0);
});

test("SMTP adapter validates From even with bounce address and guards malformed transport results", async () => {
  const fake = fakeTransport();
  const bounceAdapter = createSmtpAdapter({
    environment: {
      PAPERBOY_BOUNCE_ADDRESS: "bounce@bounces.example",
      SMTP_TLS_MODE: "disabled",
      SMTP_URL: "smtp://127.0.0.1:1025",
    },
    transportFactory: () => fake.client,
  });

  await assert.rejects(
    bounceAdapter.send(message({ from: "not-a-valid-sender" })),
    (error) =>
      error instanceof OutboundDeliveryError &&
      error.code === "invalid_envelope" &&
      error.retryable === false,
  );
  assert.equal(fake.calls.length, 0);

  const malformedResultFake = fakeTransport({
    async sendMail() {
      return { messageId: "mid-1" };
    },
  });
  const malformedAdapter = createSmtpAdapter({
    environment: {
      SMTP_TLS_MODE: "disabled",
      SMTP_URL: "smtp://127.0.0.1:1025",
    },
    transportFactory: () => malformedResultFake.client,
  });

  await assert.rejects(
    malformedAdapter.send(message()),
    (error) =>
      error instanceof OutboundDeliveryError &&
      error.code === "smtp_recipient_rejected" &&
      error.retryable === false,
  );

  // Percent-encoded control characters in SMTP_URL credentials must be rejected
  assert.throws(
    () =>
      smtpTransportOptions({
        SMTP_TLS_MODE: "disabled",
        SMTP_URL: "smtp://user%0d%0a:secret@127.0.0.1:1025",
      }),
    /SMTP_URL contains invalid credentials/,
  );

  // Null transport sendMail return must fail permanently as smtp_recipient_rejected, not retry
  const nullResultFake = fakeTransport({
    async sendMail() {
      return null;
    },
  });
  const nullResultAdapter = createSmtpAdapter({
    environment: {
      SMTP_TLS_MODE: "disabled",
      SMTP_URL: "smtp://127.0.0.1:1025",
    },
    transportFactory: () => nullResultFake.client,
  });
  await assert.rejects(
    nullResultAdapter.send(message()),
    (error) =>
      error instanceof OutboundDeliveryError &&
      error.code === "smtp_recipient_rejected" &&
      error.retryable === false,
  );
});
