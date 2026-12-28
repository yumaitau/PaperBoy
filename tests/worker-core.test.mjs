import assert from "node:assert/strict";
import test from "node:test";
import {
  DeliveryProviderError,
  buildSmtpMimeMessage,
  prepareCloudflareEmailMessage,
} from "../src/lib/email-delivery.ts";
import {
  DELIVERY_LEASE_MS,
  OutboundDeliveryError,
  httpDeliveryError,
  processNextMessage,
  routeOutboundAdapters,
  smtpDeliveryError,
  testSinkAdapter,
} from "../src/lib/worker-core.ts";

const fixedNow = new Date("2026-08-23T01:02:03.456Z");

function message(overrides = {}) {
  return {
    attemptCount: 1,
    deliveryMode: "live",
    environment: "live",
    from: "PaperBoy <news@example.com>",
    html: "<p>Private edition</p>",
    id: "11111111-1111-4111-8111-111111111111",
    orgId: "22222222-2222-4222-8222-222222222222",
    provider: "smtp",
    subject: "Morning edition",
    text: "Private edition",
    to: ["reader@example.net"],
    ...overrides,
  };
}

function fakeStore(claim, attachments = []) {
  let available = Boolean(claim);
  const calls = [];
  const store = {
    async claim(input) {
      calls.push(["claim", input]);
      if (!available) return null;
      available = false;
      return claim;
    },
    async loadAttachments(messageId) {
      calls.push(["loadAttachments", messageId]);
      return attachments;
    },
    async markFailed(input) {
      calls.push(["markFailed", input]);
      return true;
    },
    async markRetry(input) {
      calls.push(["markRetry", input]);
      return true;
    },
    async markSent(input) {
      calls.push(["markSent", input]);
      return true;
    },
  };

  return { calls, store };
}

test("a fake MTA receives the same semantic message as Cloudflare", async () => {
  const attachment = {
    content: Buffer.from("worker attachment"),
    contentType: "text/plain",
    filename: "edition.txt",
  };
  const { calls, store } = fakeStore(message(), [attachment]);
  let cloudflarePayload;
  let smtpMime;
  const adapter = {
    name: "fake-mta",
    async send(delivery) {
      smtpMime = await buildSmtpMimeMessage(delivery);
      cloudflarePayload = prepareCloudflareEmailMessage(delivery);
    },
  };

  const result = await processNextMessage({
    adapter,
    deliveryModes: ["live"],
    now: () => fixedNow,
    store,
    workerId: "fake-mta-1",
  });

  assert.deepEqual(result, { messageId: message().id, state: "sent" });
  assert.match(smtpMime.toString(), /Morning edition/);
  assert.match(smtpMime.toString(), /edition\.txt/);
  assert.deepEqual(cloudflarePayload, {
    attachments: [
      {
        content: attachment.content.toString("base64"),
        disposition: "attachment",
        filename: attachment.filename,
        type: attachment.contentType,
      },
    ],
    from: message().from,
    html: message().html,
    subject: message().subject,
    text: message().text,
    to: message().to,
  });
  assert.equal("date" in cloudflarePayload, false);
  assert.equal("dkim" in cloudflarePayload, false);
  assert.equal(calls.at(-1)[0], "markSent");
  assert.equal(calls.at(-1)[1].now.toISOString(), fixedNow.toISOString());
  assert.equal(
    calls[0][1].leaseExpiresAt.toISOString(),
    new Date(fixedNow.getTime() + DELIVERY_LEASE_MS).toISOString(),
  );
});

test("a fault while recording an accepted message never sends it again", async () => {
  for (const attemptCount of [1, 5]) {
    const { calls, store } = fakeStore(message({ attemptCount }));
    const waits = [];
    let recorded = 0;
    let sends = 0;
    store.markSent = async (input) => {
      calls.push(["markSent", input]);
      recorded += 1;
      if (recorded < 3) throw new Error("D1_ERROR: Network connection lost.");
      return true;
    };
    const result = await processNextMessage({
      adapter: {
        name: "accepting",
        async send() {
          sends += 1;
          return { providerMessageId: "accepted-1" };
        },
      },
      deliveryModes: ["live"],
      sleep: async (delayMs) => {
        waits.push(delayMs);
      },
      store,
      workerId: "worker-1",
    });
    assert.deepEqual(result, { messageId: message().id, state: "sent" });
    assert.equal(sends, 1);
    assert.deepEqual(
      calls.map(([operation]) => operation),
      ["claim", "loadAttachments", "markSent", "markSent", "markSent"],
    );
    // Every try records the same moment and receipt.
    const [first, second, third] = calls.slice(2).map(([, input]) => input);
    assert.deepEqual(second, first);
    assert.deepEqual(third, first);
    assert.equal(waits.length, 2);
    assert.ok(waits[0] < waits[1]);
  }
});

test("an accepted message that cannot be recorded is reported, not marked failed", async () => {
  const { calls, store } = fakeStore(message());
  store.markSent = async () => {
    throw new Error("D1_ERROR: Network connection lost.");
  };
  const waits = [];
  const logged = [];
  const consoleError = console.error;
  console.error = (line) => logged.push(line);
  try {
    await assert.rejects(
      processNextMessage({
        adapter: { name: "accepting", send: async () => ({ providerMessageId: "accepted-1" }) },
        deliveryModes: ["live"],
        sleep: async (delayMs) => {
          waits.push(delayMs);
        },
        store,
        workerId: "worker-1",
      }),
      /Network connection lost/,
    );
  } finally {
    console.error = consoleError;
  }
  assert.deepEqual(
    calls.map(([operation]) => operation),
    ["claim", "loadAttachments"],
  );
  // Well inside the lease, so no other worker can pick the message up meanwhile.
  assert.ok(waits.reduce((sum, wait) => sum + wait, 0) < DELIVERY_LEASE_MS / 4);
  assert.equal(logged.length, 1);
  assert.match(logged[0], /could not record message .* as accepted/);
  assert.ok(logged[0].includes(message().id));
});

test("SMTP and Cloudflare preserve the same signed tracking pixel", async () => {
  const pixelUrl =
    "https://paperboy.example/o/11111111-1111-4111-8111-111111111111/signed.gif";
  const tracked = message({
    html: `<p>Private edition</p><img src="${pixelUrl}" alt="" />`,
  });
  const smtpMime = await buildSmtpMimeMessage({
    ...tracked,
    attachments: [],
  });
  const cloudflare = prepareCloudflareEmailMessage({
    ...tracked,
    attachments: [],
  });

  assert.match(smtpMime.toString(), /signed\.gif/);
  assert.equal(cloudflare.html, tracked.html);
  assert.equal("dkim" in cloudflare, false);
});

test("HTTP 5xx is stored for retry with bounded backoff", async () => {
  const { calls, store } = fakeStore(message({ attemptCount: 1 }));
  const result = await processNextMessage({
    adapter: {
      name: "fake-http",
      async send() {
        throw httpDeliveryError(503);
      },
    },
    deliveryModes: ["live"],
    now: () => fixedNow,
    store,
    workerId: "http-worker",
  });
  const retry = calls.find(([operation]) => operation === "markRetry")[1];

  assert.deepEqual(result, { messageId: message().id, state: "retry" });
  assert.equal(retry.code, "http_503");
  assert.equal(retry.reason, "Outbound HTTP provider returned 503.");
  assert.equal(
    retry.nextAttemptAt.toISOString(),
    "2026-08-23T01:03:03.456Z",
  );
  assert.equal(calls.some(([operation]) => operation === "markFailed"), false);
});

test("SMTP 550 fails once and stores a safe permanent reason", async () => {
  const { calls, store } = fakeStore(message());
  const result = await processNextMessage({
    adapter: {
      name: "fake-mta",
      async send() {
        throw smtpDeliveryError(550);
      },
    },
    deliveryModes: ["live"],
    now: () => fixedNow,
    store,
    workerId: "smtp-worker",
  });
  const failed = calls.find(([operation]) => operation === "markFailed")[1];

  assert.deepEqual(result, { messageId: message().id, state: "failed" });
  assert.equal(failed.code, "smtp_550");
  assert.equal(failed.reason, "SMTP server returned 550.");
  assert.equal(calls.some(([operation]) => operation === "markRetry"), false);
});

test("Cloudflare's size rejection is permanent instead of wasting retries", async () => {
  const { calls, store } = fakeStore(message());
  const result = await processNextMessage({
    adapter: {
      name: "fake-cloudflare",
      async send() {
        throw new DeliveryProviderError("MESSAGE_TOO_LARGE");
      },
    },
    deliveryModes: ["live"],
    now: () => fixedNow,
    store,
    workerId: "cloudflare-worker",
  });
  const failed = calls.find(([operation]) => operation === "markFailed")[1];

  assert.equal(result.state, "failed");
  assert.equal(failed.code, "message_too_large");
  assert.equal(failed.reason, "Outbound provider rejected the message size.");
  assert.equal(calls.some(([operation]) => operation === "markRetry"), false);
});

test("the fifth transient failure exhausts retries and sanitizes diagnostics", async () => {
  const { calls, store } = fakeStore(message({ attemptCount: 5 }));
  const result = await processNextMessage({
    adapter: {
      name: "fake-http",
      async send() {
        throw new OutboundDeliveryError({
          code: "HTTP 503 unsafe!",
          reason: "Temporary\nprivate\tprovider failure.",
          retryable: true,
        });
      },
    },
    deliveryModes: ["live"],
    now: () => fixedNow,
    store,
    workerId: "retry-worker",
  });
  const failed = calls.find(([operation]) => operation === "markFailed")[1];

  assert.equal(result.state, "failed");
  assert.equal(failed.code, "http_503_unsafe_");
  assert.equal(
    failed.reason,
    "Retry limit reached after 5 attempts. Temporary private provider failure.",
  );
});

test("provider quota deferrals stay queued without exhausting attempts", async () => {
  const retryAt = new Date("2026-08-23T02:00:00.000Z");
  const { calls, store } = fakeStore(message({ attemptCount: 5 }));
  const result = await processNextMessage({
    adapter: {
      name: "quota-aware-provider",
      async send() {
        throw new OutboundDeliveryError({
          code: "provider_quota_deferred",
          consumeAttempt: false,
          reason: "Provider capacity is temporarily unavailable.",
          retryAt,
          retryable: true,
        });
      },
    },
    deliveryModes: ["live"],
    now: () => fixedNow,
    store,
    workerId: "quota-worker",
  });
  const retry = calls.find(([operation]) => operation === "markRetry")[1];

  assert.equal(result.state, "retry");
  assert.equal(retry.consumeAttempt, false);
  assert.equal(retry.nextAttemptAt.getTime(), retryAt.getTime());
  assert.equal(calls.some(([operation]) => operation === "markFailed"), false);
});

test("the built-in sink accepts test mail and rejects live mail", async () => {
  await testSinkAdapter.send({
    ...message({
      deliveryMode: "test-sink",
      environment: "test",
      provider: "test-sink",
    }),
    attachments: [],
  });

  await assert.rejects(
    testSinkAdapter.send({ ...message(), attachments: [] }),
    (error) =>
      error instanceof OutboundDeliveryError &&
      error.code === "adapter_unavailable" &&
      error.retryable === false,
  );
});

test("the mode router keeps test mail out of the live adapter", async () => {
  const calls = [];
  const adapter = routeOutboundAdapters({
    smtp: {
      name: "live",
      async send(delivery) {
        calls.push(["live", delivery.id]);
      },
    },
    "test-sink": {
      name: "test-sink",
      async send(delivery) {
        calls.push(["test-sink", delivery.id]);
      },
    },
  });

  await adapter.send(
    message({
      deliveryMode: "test-sink",
      environment: "test",
      provider: "test-sink",
    }),
  );
  await adapter.send(message());

  assert.deepEqual(calls, [
    ["test-sink", message().id],
    ["live", message().id],
  ]);
});

test("HTTP 408 and 429 retry with backoff while other 4xx remain permanent", () => {
  assert.equal(httpDeliveryError(408).retryable, true);
  assert.equal(httpDeliveryError(429).retryable, true);
  assert.equal(httpDeliveryError(503).retryable, true);
  assert.equal(httpDeliveryError(400).retryable, false);
  assert.equal(httpDeliveryError(422).retryable, false);
});

test("DeliveryProviderError TOO_MANY_RECIPIENTS maps to a distinct permanent failure code", async () => {
  const { DeliveryProviderError } = await import("../src/lib/email-delivery.ts");
  const { calls, store } = fakeStore(message());
  const result = await processNextMessage({
    adapter: {
      name: "cloudflare-email",
      async send() {
        throw new DeliveryProviderError("TOO_MANY_RECIPIENTS");
      },
    },
    deliveryModes: ["live"],
    now: () => fixedNow,
    store,
    workerId: "recipient-limit-worker",
  });
  const failed = calls.find(([operation]) => operation === "markFailed")[1];

  assert.equal(result.state, "failed");
  assert.equal(failed.code, "too_many_recipients");
  assert.match(failed.reason, /recipient count/i);
});

test("nextRetryAt and queueDelaySeconds reject invalid dates and clamp non-finite attempt counts", async () => {
  const { nextRetryAt, RETRY_DELAYS_MS } = await import("../src/lib/worker-core.ts");
  const { queueDelaySeconds } = await import("../src/lib/job-queue.ts");

  assert.equal(
    nextRetryAt(Number.NaN, fixedNow).getTime(),
    fixedNow.getTime() + RETRY_DELAYS_MS[0],
  );
  assert.equal(
    nextRetryAt(Number.POSITIVE_INFINITY, fixedNow).getTime(),
    fixedNow.getTime() + RETRY_DELAYS_MS[0],
  );
  assert.throws(() => nextRetryAt(1, new Date("not-a-date")), RangeError);
  assert.throws(
    () => queueDelaySeconds(fixedNow, new Date("not-a-date")),
    /valid date/i,
  );
});

test("processNextMessage sanitizes providerMessageId and rejects invalid clock dates", async () => {
  const { calls, store } = fakeStore(message());
  const result = await processNextMessage({
    adapter: {
      name: "noisy-mta",
      async send() {
        return {
          providerMessageId: `  <msg\r\n-id\x00-${"a".repeat(600)}>  `,
        };
      },
    },
    deliveryModes: ["live"],
    now: () => fixedNow,
    store,
    workerId: "sanitize-worker",
  });

  assert.equal(result.state, "sent");
  const markSent = calls.find(([operation]) => operation === "markSent")?.[1];
  assert.equal(markSent.providerMessageId.length, 512);
  assert.equal(markSent.providerMessageId.startsWith("<msg-id-aaaa"), true);
  assert.equal(/[\u0000-\u001f\u007f]/.test(markSent.providerMessageId), false);

  const blank = fakeStore(message());
  await processNextMessage({
    adapter: {
      name: "blank-mta",
      async send() {
        return { providerMessageId: " \r\n\t " };
      },
    },
    deliveryModes: ["live"],
    now: () => fixedNow,
    store: blank.store,
    workerId: "sanitize-worker",
  });
  assert.equal(
    blank.calls.find(([operation]) => operation === "markSent")?.[1]
      .providerMessageId,
    null,
  );

  await assert.rejects(
    () =>
      processNextMessage({
        adapter: testSinkAdapter,
        deliveryModes: ["test-sink"],
        now: () => new Date("not-a-date"),
        store: fakeStore(message()).store,
        workerId: "bad-clock",
      }),
    RangeError,
  );
});

test("every adapter gets a text part, and the sender's own text is never replaced", async () => {
  const deliveredText = async (overrides) => {
    let text;
    const { store } = fakeStore(message(overrides));
    await processNextMessage({
      adapter: {
        name: "capture",
        async send(delivery) {
          text = delivery.text;
        },
      },
      deliveryModes: ["live"],
      now: () => fixedNow,
      store,
      workerId: "text-1",
    });
    return text;
  };

  const html = '<p>Hello <a href="https://example.com/a">there</a></p>';
  assert.equal(await deliveredText({ html, text: null }), "Hello there (https://example.com/a)");
  assert.equal(await deliveredText({ html, text: "My words" }), "My words");
  assert.equal(await deliveredText({ html: '<img src="x">', text: null }), null);
  assert.equal(await deliveredText({ html: null, text: "Only text" }), "Only text");
});
