import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import test from "node:test";
import { PaperBoy, PaperBoyError } from "../packages/sdk/src/index.ts";

const messageId = "22222222-2222-4222-8222-222222222222";

async function requestBody(request) {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

test("TypeScript SDK sends one email and gets it from a test HTTP server", async () => {
  const requests = [];
  const server = createServer(async (request, response) => {
    requests.push({
      authorization: request.headers.authorization,
      idempotencyKey: request.headers["idempotency-key"],
      method: request.method,
      url: request.url,
    });
    response.setHeader("Content-Type", "application/json");

    if (request.method === "POST" && request.url === "/api/v1/emails") {
      const body = await requestBody(request);
      assert.equal(body.subject, "SDK proof");
      assert.deepEqual(body.to, ["reader@example.net"]);
      response.end(JSON.stringify({ id: messageId }));
      return;
    }

    if (
      request.method === "GET" &&
      request.url === `/api/v1/emails/${messageId}`
    ) {
      response.end(
        JSON.stringify({
          attachments: [],
          attempt_count: 0,
          created_at: "2026-08-24T00:00:00.000Z",
          delivery_mode: "test-sink",
          domain_id: null,
          environment: "test",
          failed_at: null,
          failure_reason: null,
          from: "news@example.com",
          html: null,
          id: messageId,
          last_attempt_at: null,
          last_error_code: null,
          next_attempt_at: "2026-08-24T00:00:00.000Z",
          object: "email",
          open_tracking_enabled: false,
          click_tracking_enabled: false,
          provider: "test-sink",
          sent_at: null,
          status: "queued",
          subject: "SDK proof",
          tags: [],
          text: "Provider-neutral body",
          to: ["reader@example.net"],
          updated_at: "2026-08-24T00:00:00.000Z",
        }),
      );
      return;
    }

    response.statusCode = 404;
    response.end(JSON.stringify({ error: { code: "not_found", message: "Missing" } }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");

  try {
    const address = server.address();
    assert.equal(typeof address, "object");
    const client = new PaperBoy({
      apiKey: "pb_test_sdk-proof",
      baseUrl: `http://127.0.0.1:${address.port}`,
    });
    const queued = await client.send(
      {
        from: "news@example.com",
        subject: "SDK proof",
        text: "Provider-neutral body",
        to: ["reader@example.net"],
      },
      { idempotencyKey: "sdk-proof-1" },
    );
    const message = await client.get(queued.id);

    assert.equal(queued.id, messageId);
    assert.equal(message.id, messageId);
    assert.equal(message.created_at, "2026-08-24T00:00:00.000Z");
    assert.deepEqual(requests, [
      {
        authorization: "Bearer pb_test_sdk-proof",
        idempotencyKey: "sdk-proof-1",
        method: "POST",
        url: "/api/v1/emails",
      },
      {
        authorization: "Bearer pb_test_sdk-proof",
        idempotencyKey: undefined,
        method: "GET",
        url: `/api/v1/emails/${messageId}`,
      },
    ]);
  } finally {
    await new Promise((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  }
});

test("TypeScript SDK validates inputs, wraps body read errors, and parses Retry-After header", async () => {
  assert.throws(
    () => new PaperBoy({ apiKey: "pb_test_abc\r\nX-Injected: 1", baseUrl: "https://paperboy.test" }),
    TypeError,
  );

  const client = new PaperBoy({
    apiKey: "pb_test_ok",
    baseUrl: "https://paperboy.test",
    fetch: async (url) => {
      if (url.endsWith("/api/v1/emails/broken-stream")) {
        return {
          ok: true,
          status: 200,
          text: () => Promise.reject(new Error("socket closed")),
        };
      }
      return {
        headers: new Headers({ "Retry-After": "42" }),
        ok: false,
        status: 429,
        text: async () => "Too Many Requests",
      };
    },
  });

  assert.throws(() => client.get("   "), TypeError);
  assert.throws(() => client.get(" msg-1 "), TypeError);
  assert.throws(() => client.get("msg-1\n"), TypeError);
  assert.throws(() => client.get("."), TypeError);
  assert.throws(() => client.get(".."), TypeError);
  assert.throws(() => client.get("bad\ud800id"), TypeError);
  assert.throws(
    () =>
      client.send(
        { from: "a@example.com", subject: "Hi", text: "Hi", to: "b@example.net" },
        { idempotencyKey: "bad\nkey" },
      ),
    TypeError,
  );

  await assert.rejects(
    () => client.get("broken-stream"),
    (error) => error instanceof PaperBoyError && error.code === "network_error" && error.status === 0,
  );

  await assert.rejects(
    () => client.get("rate-limited"),
    (error) =>
      error instanceof PaperBoyError &&
      error.status === 429 &&
      error.retryAfterSeconds === 42,
  );
});

test("TypeScript SDK parses HTTP-date Retry-After and ignores negative or non-finite JSON retry_after_seconds", async () => {
  const futureDate = new Date(Date.now() + 60_000).toUTCString();
  const client = new PaperBoy({
    apiKey: "pb_test_ok",
    baseUrl: "https://paperboy.test",
    fetch: async (url) => {
      if (url.endsWith("/api/v1/emails/http-date")) {
        return {
          headers: new Headers({ "Retry-After": futureDate }),
          ok: false,
          status: 429,
          text: async () =>
            JSON.stringify({
              error: {
                code: "rate_limited",
                message: "Slow down",
                retry_after_seconds: -5,
              },
            }),
        };
      }
      return {
        headers: new Headers({ "Retry-After": "Wed, 21 Oct 2015 07:28:00 GMT" }),
        ok: false,
        status: 503,
        text: async () => "Service Unavailable",
      };
    },
  });

  await assert.rejects(
    () => client.get("http-date"),
    (error) =>
      error instanceof PaperBoyError &&
      error.status === 429 &&
      typeof error.retryAfterSeconds === "number" &&
      error.retryAfterSeconds >= 50 &&
      error.retryAfterSeconds <= 65,
  );

  await assert.rejects(
    () => client.get("past-date"),
    (error) =>
      error instanceof PaperBoyError &&
      error.status === 503 &&
      error.retryAfterSeconds === 0,
  );
});

test("TypeScript SDK enforces timeoutMs, caller AbortSignal, response size bounds, and object payloads", async () => {
  assert.throws(
    () => new PaperBoy({ apiKey: "pb_test_ok", baseUrl: "https://paperboy.test", timeoutMs: 0 }),
    TypeError,
  );
  assert.throws(
    () => new PaperBoy({ apiKey: "pb_test_ok", baseUrl: "https://paperboy.test", timeoutMs: 1.5 }),
    TypeError,
  );

  let cancelledOversized = false;
  const client = new PaperBoy({
    apiKey: "pb_test_ok",
    baseUrl: "https://paperboy.test",
    timeoutMs: 25,
    fetch: async (url, request) => {
      if (url.endsWith("/api/v1/emails/oversized")) {
        return {
          body: {
            cancel: async () => {
              cancelledOversized = true;
            },
          },
          headers: new Headers({ "content-length": String(25 * 1024 * 1024) }),
          ok: true,
          status: 200,
          text: async () => "{}",
        };
      }
      return new Promise((_, reject) => {
        if (request.signal?.aborted) {
          reject(request.signal.reason ?? new Error("aborted"));
          return;
        }
        request.signal?.addEventListener("abort", () => {
          reject(request.signal.reason ?? new Error("aborted"));
        });
      });
    },
  });

  assert.throws(() => client.send(null), TypeError);

  await assert.rejects(
    () => client.get("oversized"),
    (error) =>
      error instanceof PaperBoyError &&
      error.code === "response_too_large" &&
      error.status === 200,
  );
  assert.equal(cancelledOversized, true);

  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    () => client.get("aborted", { signal: controller.signal }),
    (error) =>
      error instanceof PaperBoyError &&
      error.code === "request_aborted" &&
      error.status === 0,
  );

  await assert.rejects(
    () => client.get("slow"),
    (error) =>
      error instanceof PaperBoyError &&
      error.code === "timeout" &&
      error.status === 0,
  );
});

test("TypeScript SDK enforces streaming response size bounds without Content-Length and rejects non-plain payloads", async () => {
  let streamCancelled = false;
  const encoder = new TextEncoder();
  const client = new PaperBoy({
    apiKey: "pb_test_ok",
    baseUrl: "https://paperboy.test",
    fetch: async (url) => {
      if (url.endsWith("/api/v1/emails/chunked-too-big")) {
        let pulls = 0;
        const chunk = new Uint8Array(2 * 1024 * 1024);
        return {
          body: new ReadableStream({
            cancel() {
              streamCancelled = true;
            },
            pull(controller) {
              pulls += 1;
              if (pulls <= 15) controller.enqueue(chunk);
              else controller.close();
            },
          }),
          headers: new Headers(),
          ok: true,
          status: 200,
          text: async () => {
            throw new Error("should stream instead of calling text()");
          },
        };
      }
      return {
        body: new ReadableStream({
          start(controller) {
            controller.enqueue(encoder.encode('{"id":"'));
            controller.enqueue(encoder.encode(`${messageId}"}`));
            controller.close();
          },
        }),
        headers: new Headers(),
        ok: true,
        status: 200,
        text: async () => {
          throw new Error("should stream instead of calling text()");
        },
      };
    },
  });

  assert.throws(() => client.send(new Date()), TypeError);
  assert.throws(
    () => new PaperBoy({ apiKey: "pb_test_ok", baseUrl: " https://paperboy.test" }),
    TypeError,
  );
  assert.throws(
    () => new PaperBoy({ apiKey: "pb_test_ok", baseUrl: "https://paperboy.test\r\n" }),
    TypeError,
  );
  assert.throws(
    () =>
      client.send(
        { from: "a@example.com", subject: "Hi", text: "Hi", to: "b@example.net" },
        null,
      ),
    TypeError,
  );
  assert.throws(() => client.get("chunked-ok", null), TypeError);

  const ok = await client.get("chunked-ok");
  assert.equal(ok.id, messageId);

  await assert.rejects(
    () => client.get("chunked-too-big"),
    (error) =>
      error instanceof PaperBoyError &&
      error.code === "response_too_large" &&
      error.status === 200,
  );
  assert.equal(streamCancelled, true);
});

test("TypeScript SDK rejects overflowing Content-Length, non-function fetch, non-AbortSignal signal, and >256-char idempotencyKey", async () => {
  assert.throws(
    () => new PaperBoy({ apiKey: "pb_test_ok", baseUrl: "https://paperboy.test", fetch: "nope" }),
    TypeError,
  );

  let cancelledOverflow = false;
  let readAttempted = false;
  const client = new PaperBoy({
    apiKey: "pb_test_ok",
    baseUrl: "https://paperboy.test",
    fetch: async (url) => {
      if (url.endsWith("/api/v1/emails/overflow-cl")) {
        return {
          body: {
            cancel: async () => {
              cancelledOverflow = true;
            },
            getReader: () => {
              readAttempted = true;
              throw new Error("should not read body");
            },
          },
          headers: new Headers({ "content-length": "999999999999999999999999999999999" }),
          ok: true,
          status: 200,
          text: async () => {
            readAttempted = true;
            return "{}";
          },
        };
      }
      return {
        headers: new Headers({ "Retry-After": "9".repeat(200) }),
        ok: false,
        status: 429,
        text: async () => "Too Many Requests",
      };
    },
  });

  assert.throws(() => client.get("id-1", { signal: { aborted: false } }), TypeError);
  assert.throws(
    () =>
      client.send(
        { from: "a@example.com", subject: "Hi", text: "Hi", to: "b@example.net" },
        { signal: "not-a-signal" },
      ),
    TypeError,
  );
  assert.throws(
    () =>
      client.send(
        { from: "a@example.com", subject: "Hi", text: "Hi", to: "b@example.net" },
        { idempotencyKey: "k".repeat(257) },
      ),
    TypeError,
  );

  await assert.rejects(
    () => client.get("overflow-cl"),
    (error) =>
      error instanceof PaperBoyError &&
      error.code === "response_too_large" &&
      error.status === 200,
  );
  assert.equal(cancelledOverflow, true);
  assert.equal(readAttempted, false);

  await assert.rejects(
    () => client.get("huge-retry-after"),
    (error) =>
      error instanceof PaperBoyError &&
      error.status === 429 &&
      error.retryAfterSeconds === null,
  );
});

test("TypeScript SDK rejects whitespace in apiKey/idempotencyKey and refuses HTTP redirects", async () => {
  assert.throws(
    () => new PaperBoy({ apiKey: "pb_test_abc def", baseUrl: "https://paperboy.test" }),
    TypeError,
  );
  assert.throws(
    () => new PaperBoy({ apiKey: "pb_test_café", baseUrl: "https://paperboy.test" }),
    TypeError,
  );

  let seenRedirectMode = null;
  const mockClient = new PaperBoy({
    apiKey: "pb_test_ok",
    baseUrl: "https://paperboy.test",
    fetch: async (_url, request) => {
      seenRedirectMode = request.redirect;
      return {
        headers: new Headers(),
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ id: messageId }),
      };
    },
  });
  assert.throws(
    () =>
      mockClient.send(
        { from: "a@example.com", subject: "Hi", text: "Hi", to: "b@example.net" },
        { idempotencyKey: "has space" },
      ),
    TypeError,
  );
  assert.throws(
    () =>
      mockClient.send(
        { from: "a@example.com", subject: "Hi", text: "Hi", to: "b@example.net" },
        { idempotencyKey: "café" },
      ),
    TypeError,
  );
  await mockClient.send(
    { from: "a@example.com", subject: "Hi", text: "Hi", to: "b@example.net" },
    { idempotencyKey: "order-111" },
  );
  assert.equal(seenRedirectMode, "manual");

  let targetHits = 0;
  const server = createServer((request, response) => {
    if (request.url === "/redirected") {
      targetHits += 1;
      response.statusCode = 200;
      response.end(JSON.stringify({ id: messageId }));
      return;
    }
    response.statusCode = 302;
    response.setHeader("Location", "/redirected");
    response.end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    assert.equal(typeof address, "object");
    const liveClient = new PaperBoy({
      apiKey: "pb_test_secret",
      baseUrl: `http://127.0.0.1:${address.port}`,
    });
    await assert.rejects(
      () => liveClient.get(messageId),
      (error) =>
        error instanceof PaperBoyError &&
        error.code === "request_failed" &&
        error.status === 302,
    );
    assert.equal(targetHits, 0);
  } finally {
    await new Promise((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  }
});

test("TypeScript SDK cancels response stream reader on mid-stream read errors", async () => {
  let cancelled = false;
  let released = false;
  const client = new PaperBoy({
    apiKey: "pb_test_ok",
    baseUrl: "https://paperboy.test",
    fetch: async () => ({
      body: {
        getReader: () => ({
          cancel: async () => {
            cancelled = true;
          },
          read: async () => {
            throw new Error("socket reset mid-stream");
          },
          releaseLock: () => {
            released = true;
          },
        }),
      },
      headers: new Headers(),
      ok: true,
      status: 200,
      text: async () => "{}",
    }),
  });

  await assert.rejects(
    () => client.get(messageId),
    (error) =>
      error instanceof PaperBoyError &&
      error.code === "network_error" &&
      error.status === 0,
  );
  assert.equal(cancelled, true);
  assert.equal(released, true);
});
