import assert from "node:assert/strict";
import { createServer } from "node:http";
import test from "node:test";
import {
  createWebhookSigningSecret,
  encryptWebhookSigningSecret,
  verifyWebhookSignature,
  webhookEventBody,
} from "../src/lib/webhook-core.ts";
import {
  createDohResolver,
  processNextWebhook,
} from "../src/lib/webhook-worker-core.ts";

const firstAttemptAt = new Date("2026-08-24T01:02:03.000Z");
const secondAttemptAt = new Date("2026-08-24T01:03:03.000Z");

function fakeStore(claim) {
  let available = true;
  let attemptCount = 0;
  const calls = [];

  return {
    calls,
    store: {
      async claim(input) {
        calls.push(["claim", input]);

        if (!available) return null;
        available = false;
        attemptCount += 1;
        return { ...claim, attemptCount };
      },
      async markDelivered(input) {
        calls.push(["markDelivered", input]);
        return true;
      },
      async markFailed(input) {
        calls.push(["markFailed", input]);
        return true;
      },
      async markRetry(input) {
        calls.push(["markRetry", input]);
        available = true;
        return true;
      },
    },
  };
}

test("local receiver verifies retries and 2xx stops delivery", async () => {
  const encryptionKey = Buffer.alloc(32, 9);
  const secret = createWebhookSigningSecret();
  const endpointId = "11111111-1111-4111-8111-111111111111";
  const eventId = "22222222-2222-4222-8222-222222222222";
  const orgId = "33333333-3333-4333-8333-333333333333";
  const body = webhookEventBody({
    createdAt: firstAttemptAt,
    environment: "live",
    messageId: "44444444-4444-4444-8444-444444444444",
    type: "delivered",
  });
  const requests = [];
  const responseStatuses = [503, 204];
  const server = createServer((request, response) => {
    const chunks = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => {
      const receivedBody = Buffer.concat(chunks).toString("utf8");
      const timestamp = request.headers["webhook-timestamp"];
      requests.push({
        body: receivedBody,
        headers: request.headers,
        verified: verifyWebhookSignature({
          body: receivedBody,
          headers: {
            "webhook-id": request.headers["webhook-id"],
            "webhook-signature": request.headers["webhook-signature"],
            "webhook-timestamp": timestamp,
          },
          now: new Date(Number(timestamp) * 1000),
          secret,
        }),
      });
      response.statusCode = responseStatuses.shift() ?? 500;
      response.end();
    });
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  assert.equal(typeof address, "object");
  const { calls, store } = fakeStore({
    body,
    encryptedSecret: encryptWebhookSigningSecret({
      context: { endpointId, orgId },
      encryptionKey,
      secret,
    }),
    endpointId,
    eventId,
    id: "55555555-5555-4555-8555-555555555555",
    orgId,
    url: `http://127.0.0.1:${address.port}/paperboy`,
  });

  try {
    const first = await processNextWebhook({
      encryptionKey,
      now: () => firstAttemptAt,
      store,
      workerId: "webhook-worker",
    });
    const retry = calls.find(([operation]) => operation === "markRetry")[1];

    assert.deepEqual(first, {
      deliveryId: "55555555-5555-4555-8555-555555555555",
      state: "retry",
    });
    assert.equal(retry.code, "webhook_http_503");
    assert.equal(retry.responseStatus, 503);
    assert.equal(
      retry.nextAttemptAt.toISOString(),
      secondAttemptAt.toISOString(),
    );

    const second = await processNextWebhook({
      encryptionKey,
      now: () => secondAttemptAt,
      store,
      workerId: "webhook-worker",
    });

    assert.deepEqual(second, {
      deliveryId: "55555555-5555-4555-8555-555555555555",
      state: "delivered",
    });
    assert.equal(
      calls.filter(([operation]) => operation === "markRetry").length,
      1,
    );
    assert.equal(
      calls.filter(([operation]) => operation === "markDelivered").length,
      1,
    );
    assert.equal(calls.some(([operation]) => operation === "markFailed"), false);
    assert.equal(requests.length, 2);
    assert.equal(requests.every((received) => received.verified), true);
    assert.equal(requests.every((received) => received.body === body), true);
    assert.equal(requests[0].headers["webhook-id"], eventId);
    assert.equal(requests[1].headers["webhook-id"], eventId);
    assert.notEqual(
      requests[0].headers["webhook-signature"],
      requests[1].headers["webhook-signature"],
    );
  } finally {
    await new Promise((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
});

test("a fault while recording a delivered webhook does not deliver it again", async () => {
  const encryptionKey = Buffer.alloc(32, 4);
  const endpointId = "66666666-6666-4666-8666-666666666666";
  const orgId = "77777777-7777-4777-8777-777777777777";
  const { calls, store } = fakeStore({
    body: "{}",
    encryptedSecret: encryptWebhookSigningSecret({
      context: { endpointId, orgId },
      encryptionKey,
      secret: createWebhookSigningSecret(),
    }),
    endpointId,
    eventId: "88888888-8888-4888-8888-888888888888",
    id: "99999999-9999-4999-8999-999999999999",
    orgId,
    url: "https://hooks.example.com/paperboy",
  });
  let faults = 2;
  const markDelivered = store.markDelivered;
  store.markDelivered = async (input) => {
    if (faults-- > 0) throw new Error("D1_ERROR: Network connection lost.");
    return markDelivered(input);
  };
  let posts = 0;
  const result = await processNextWebhook({
    encryptionKey,
    fetch: async () => {
      posts += 1;
      return new Response(null, { status: 204 });
    },
    resolve: async () => ["93.184.216.34"],
    sleep: async () => {},
    store,
    workerId: "webhook-worker",
  });
  assert.equal(result.state, "delivered");
  assert.equal(posts, 1);
  assert.deepEqual(
    calls.map(([operation]) => operation),
    ["claim", "markDelivered"],
  );
});

test("4xx fails once without retry", async () => {
  const encryptionKey = Buffer.alloc(32, 4);
  const endpointId = "66666666-6666-4666-8666-666666666666";
  const orgId = "77777777-7777-4777-8777-777777777777";
  const secret = createWebhookSigningSecret();
  const { calls, store } = fakeStore({
    body: "{}",
    encryptedSecret: encryptWebhookSigningSecret({
      context: { endpointId, orgId },
      encryptionKey,
      secret,
    }),
    endpointId,
    eventId: "88888888-8888-4888-8888-888888888888",
    id: "99999999-9999-4999-8999-999999999999",
    orgId,
    url: "https://hooks.example.com/paperboy",
  });
  const result = await processNextWebhook({
    encryptionKey,
    fetch: async () => new Response(null, { status: 400 }),
    resolve: async () => ["93.184.216.34"],
    now: () => firstAttemptAt,
    store,
    workerId: "webhook-worker",
  });
  const failed = calls.find(([operation]) => operation === "markFailed")[1];

  assert.equal(result.state, "failed");
  assert.equal(failed.code, "webhook_http_400");
  assert.equal(failed.responseStatus, 400);
  assert.equal(calls.some(([operation]) => operation === "markRetry"), false);
});

test("408 and 429 webhook responses are retried", async () => {
  const encryptionKey = Buffer.alloc(32, 5);
  const endpointId = "66666666-6666-4666-8666-666666666666";
  const orgId = "77777777-7777-4777-8777-777777777777";
  const secret = createWebhookSigningSecret();

  for (const status of [408, 429]) {
    const { calls, store } = fakeStore({
      body: "{}",
      encryptedSecret: encryptWebhookSigningSecret({
        context: { endpointId, orgId },
        encryptionKey,
        secret,
      }),
      endpointId,
      eventId: "88888888-8888-4888-8888-888888888888",
      id: "99999999-9999-4999-8999-999999999999",
      orgId,
      url: "https://hooks.example.com/paperboy",
    });
    const result = await processNextWebhook({
      encryptionKey,
      fetch: async () => new Response(null, { status }),
      resolve: async () => ["93.184.216.34"],
      now: () => firstAttemptAt,
      store,
      workerId: "webhook-worker",
    });
    const retry = calls.find(([operation]) => operation === "markRetry")?.[1];

    assert.equal(result.state, "retry");
    assert.equal(retry.code, `webhook_http_${status}`);
    assert.equal(retry.responseStatus, status);
  }
});

test("malformed, non-HTTPS, and credential-bearing stored webhook URLs fail immediately without retrying", async () => {
  const encryptionKey = Buffer.alloc(32, 6);
  const endpointId = "66666666-6666-4666-8666-666666666666";
  const orgId = "77777777-7777-4777-8777-777777777777";
  const secret = createWebhookSigningSecret();

  for (const url of [
    "not a url",
    "ftp://hooks.example.com/paperboy",
    "http://hooks.example.com/paperboy",
    "https://user:pass@hooks.example.com/paperboy",
    "https://hooks.example.com/paperboy#secret",
    "https://hooks.internal/paperboy",
    "https://printer.local/paperboy",
    "https://router.home.arpa/paperboy",
    "https://hooks.example.com/\npaperboy",
    "https://hooks.example.com/\tpaperboy",
  ]) {
    const { calls, store } = fakeStore({
      body: "{}",
      encryptedSecret: encryptWebhookSigningSecret({
        context: { endpointId, orgId },
        encryptionKey,
        secret,
      }),
      endpointId,
      eventId: "88888888-8888-4888-8888-888888888888",
      id: "99999999-9999-4999-8999-999999999999",
      orgId,
      url,
    });
    let fetched = false;
    const result = await processNextWebhook({
      encryptionKey,
      fetch: async () => {
        fetched = true;
        return new Response(null, { status: 204 });
      },
      resolve: async () => ["93.184.216.34"],
      now: () => firstAttemptAt,
      store,
      workerId: "webhook-worker",
    });
    const failed = calls.find(([operation]) => operation === "markFailed")?.[1];

    assert.equal(fetched, false);
    assert.equal(result.state, "failed");
    assert.equal(failed.code, "webhook_destination_blocked");
    assert.equal(calls.some(([operation]) => operation === "markRetry"), false);
  }
});

test("createDohResolver handles null/non-object DoH responses and malformed Answer entries", async () => {
  for (const raw of ["null", "[]", "\"bad\""]) {
    const resolver = createDohResolver({
      fetch: async () => new Response(raw, { status: 200 }),
    });
    await assert.rejects(
      () => resolver("hooks.example.com"),
      /DNS-over-HTTPS lookup failed/,
    );
  }

  const mixedResolver = createDohResolver({
    fetch: async (input) => {
      const url = new URL(String(input));
      if (url.searchParams.get("type") === "A") {
        return new Response(
          JSON.stringify({
            Status: 0,
            Answer: [null, "bad", { type: 1, data: "93.184.216.34" }],
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ Status: 0, Answer: [null] }), {
        status: 200,
      });
    },
  });
  assert.deepEqual(await mixedResolver("hooks.example.com"), ["93.184.216.34"]);

  let overflowCancelled = false;
  let overflowRead = false;
  const overflowResolver = createDohResolver({
    fetch: async () => ({
      body: {
        cancel: async () => {
          overflowCancelled = true;
        },
        getReader: () => {
          overflowRead = true;
          throw new Error("should not read oversized DoH stream");
        },
      },
      headers: new Headers({ "content-length": "9".repeat(400) }),
      ok: true,
      status: 200,
    }),
  });
  await assert.rejects(
    () => overflowResolver("hooks.example.com"),
    /DNS-over-HTTPS response exceeded size limit/,
  );
  assert.equal(overflowCancelled, true);
  assert.equal(overflowRead, false);

  let nonFiniteCancelled = false;
  const nonFiniteResolver = createDohResolver({
    fetch: async () => {
      const stream = new ReadableStream({
        pull(controller) {
          controller.enqueue(new Uint8Array([123, 125]));
        },
        cancel() {
          nonFiniteCancelled = true;
        },
      });
      return new Response(stream, {
        headers: { "content-length": "9".repeat(400) },
        status: 200,
      });
    },
  });
  await assert.rejects(() => nonFiniteResolver("hooks.example.com"), /size limit/);
  assert.equal(nonFiniteCancelled, true);
});

test("PAPERBOY_WEBHOOK_ALLOW_PRIVATE_NETWORKS still rejects non-HTTP schemes, credentials, and control chars", async () => {
  const previous = process.env.PAPERBOY_WEBHOOK_ALLOW_PRIVATE_NETWORKS;
  process.env.PAPERBOY_WEBHOOK_ALLOW_PRIVATE_NETWORKS = "true";
  const encryptionKey = Buffer.alloc(32, 7);
  const endpointId = "66666666-6666-4666-8666-666666666666";
  const orgId = "77777777-7777-4777-8777-777777777777";
  const secret = createWebhookSigningSecret();
  try {
    for (const url of [
      "ftp://10.0.0.1/hook",
      "file:///etc/passwd",
      "https://user:pass@10.0.0.1/hook",
      "https://10.0.0.1/\nhook",
    ]) {
      const { calls, store } = fakeStore({
        body: "{}",
        encryptedSecret: encryptWebhookSigningSecret({
          context: { endpointId, orgId },
          encryptionKey,
          secret,
        }),
        endpointId,
        eventId: "88888888-8888-4888-8888-888888888888",
        id: "99999999-9999-4999-8999-999999999999",
        orgId,
        url,
      });
      let fetched = false;
      const result = await processNextWebhook({
        encryptionKey,
        fetch: async () => {
          fetched = true;
          return new Response(null, { status: 204 });
        },
        now: () => firstAttemptAt,
        store,
        workerId: "webhook-worker",
      });
      const failed = calls.find(([operation]) => operation === "markFailed")?.[1];
      assert.equal(fetched, false);
      assert.equal(result.state, "failed");
      assert.equal(failed.code, "webhook_destination_blocked");
    }
  } finally {
    if (previous === undefined) {
      delete process.env.PAPERBOY_WEBHOOK_ALLOW_PRIVATE_NETWORKS;
    } else {
      process.env.PAPERBOY_WEBHOOK_ALLOW_PRIVATE_NETWORKS = previous;
    }
  }
});

test("processNextWebhook rejects an invalid clock Date before claiming", async () => {
  const { store } = fakeStore({
    body: "{}",
    encryptedSecret: "v1.a.b.c",
    endpointId: "66666666-6666-4666-8666-666666666666",
    eventId: "88888888-8888-4888-8888-888888888888",
    id: "99999999-9999-4999-8999-999999999999",
    orgId: "77777777-7777-4777-8777-777777777777",
    url: "https://hooks.example.com/paperboy",
  });
  await assert.rejects(
    () =>
      processNextWebhook({
        now: () => new Date("invalid"),
        store,
        workerId: "webhook-worker",
      }),
    RangeError,
  );
});

test("an event is not posted for ever when nothing confirms it", async () => {
  const { calls, store } = fakeStore({ id: "stranded" });
  const claim = store.claim;
  let posted = 0;
  const attempt = (attemptCount) =>
    processNextWebhook({
      fetch: async () => {
        posted += 1;
        return new Response(null, { status: 204 });
      },
      now: () => firstAttemptAt,
      store: { ...store, claim: async (input) => ({ ...(await claim(input)), attemptCount }) },
      workerId: "worker",
    });
  // As many workers as it has attempts have vanished with it already.
  assert.deepEqual(await attempt(12), { deliveryId: "stranded", state: "failed" });
  assert.equal(posted, 0);
  assert.equal(calls.at(-1)[1].code, "webhook_delivery_unconfirmed");
});

test("an event outlasts a receiver that is down for a day", async () => {
  const encryptionKey = Buffer.alloc(32, 9);
  const claim = {
    body: "{}",
    endpointId: "11111111-1111-4111-8111-111111111111",
    eventId: "22222222-2222-4222-8222-222222222222",
    id: "55555555-5555-4555-8555-555555555555",
    orgId: "33333333-3333-4333-8333-333333333333",
    url: "https://hooks.example.com/paperboy",
  };
  claim.encryptedSecret = encryptWebhookSigningSecret({
    context: { endpointId: claim.endpointId, orgId: claim.orgId },
    encryptionKey,
    secret: createWebhookSigningSecret(),
  });
  const hour = 60 * 60 * 1000;
  /** Tries whenever the last answer says to, until the event is done with. */
  async function deliver(downForMs) {
    const { calls, store } = fakeStore(claim);
    const waits = [];
    let clock = firstAttemptAt.getTime();
    for (;;) {
      const { state } = await processNextWebhook({
        encryptionKey,
        fetch: async () => new Response(null, { status: clock < firstAttemptAt.getTime() + downForMs ? 530 : 204 }),
        now: () => new Date(clock),
        resolve: async () => ["93.184.216.34"],
        store,
        workerId: "worker",
      });
      if (state !== "retry") return { after: clock - firstAttemptAt.getTime(), reason: calls.at(-1)[1].reason, state, waits };
      const next = calls.at(-1)[1].nextAttemptAt.getTime();
      waits.push((next - clock) / 60_000);
      clock = next;
    }
  }

  const back = await deliver(24 * hour);
  assert.equal(back.state, "delivered");
  assert.ok(back.after - 24 * hour <= 4 * hour, "It arrives within four hours of the receiver coming back");

  const gone = await deliver(Infinity);
  assert.equal(gone.state, "failed");
  assert.match(gone.reason, /^Retry limit reached after 11 attempts\./);
  assert.deepEqual(gone.waits, [1, 5, 30, 120, 240, 240, 240, 240, 240, 240]);
});
