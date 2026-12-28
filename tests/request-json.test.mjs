import assert from "node:assert/strict";
import test from "node:test";
import {
  MAX_CONTROL_JSON_BYTES,
  readBoundedBytes,
  readBoundedJson,
  readBoundedJsonOrResponse,
  RequestJsonError,
} from "../src/lib/request-json.ts";
import { handleSendBroadcastRequest } from "../src/lib/broadcast-http.ts";
import { handleShareEmailRequest } from "../src/lib/message-http.ts";
import { handleCreateWebhookRequest } from "../src/lib/webhook-http.ts";

const principal = {
  actorUserId: "user-1",
  apiKeyId: "11111111-1111-4111-8111-111111111111",
  environment: "test",
  orgId: "22222222-2222-4222-8222-222222222222",
  scopes: null,
};

test("readBoundedJson parses valid bodies and handles allowEmpty", async () => {
  const valid = await readBoundedJson(
    new Request("https://paperboy.test/api", {
      body: JSON.stringify({ ok: true }),
      headers: { "content-type": "application/json" },
      method: "POST",
    }),
    { maxBytes: 1024 },
  );
  assert.deepEqual(valid, { ok: true });

  const emptyAllowed = await readBoundedJson(
    new Request("https://paperboy.test/api", { method: "POST" }),
    { allowEmpty: true, maxBytes: 1024 },
  );
  assert.deepEqual(emptyAllowed, {});

  const whitespaceAllowed = await readBoundedJson(
    new Request("https://paperboy.test/api", { body: "   \n\t ", method: "POST" }),
    { allowEmpty: true, maxBytes: 1024 },
  );
  assert.deepEqual(whitespaceAllowed, {});

  await assert.rejects(
    readBoundedJson(new Request("https://paperboy.test/api", { method: "POST" }), {
      maxBytes: 1024,
    }),
    (error) => error instanceof RequestJsonError && error.code === "INVALID_JSON",
  );
});

test("readBoundedJson rejects oversized Content-Length and streamed bodies without buffering", async () => {
  let headerCancelled = false;
  const headerRequest = new Request("https://paperboy.test/api", {
    body: new ReadableStream({
      cancel() {
        headerCancelled = true;
      },
      start(controller) {
        controller.enqueue(new TextEncoder().encode("{}"));
      },
    }),
    duplex: "half",
    headers: { "content-length": "2048" },
    method: "POST",
  });
  await assert.rejects(
    readBoundedJson(headerRequest, { maxBytes: 1024 }),
    (error) => error instanceof RequestJsonError && error.code === "TOO_LARGE",
  );
  assert.equal(headerCancelled, true);

  let streamCancelled = false;
  let pulledChunks = 0;
  const streamRequest = new Request("https://paperboy.test/api", {
    body: new ReadableStream({
      cancel() {
        streamCancelled = true;
      },
      pull(controller) {
        pulledChunks += 1;
        controller.enqueue(new Uint8Array(600).fill(0x20));
      },
    }),
    duplex: "half",
    method: "POST",
  });
  await assert.rejects(
    readBoundedJson(streamRequest, { maxBytes: 1024 }),
    (error) => error instanceof RequestJsonError && error.code === "TOO_LARGE",
  );
  assert.equal(streamCancelled, true);
  assert.ok(pulledChunks <= 3);
});

test("readBoundedJson rejects invalid UTF-8 bytes and malformed JSON as 400", async () => {
  const badUtf8 = await readBoundedJsonOrResponse(
    new Request("https://paperboy.test/api", {
      body: new Uint8Array([0xff, 0xfe]),
      method: "POST",
    }),
    { maxBytes: 1024 },
  );
  assert.equal(badUtf8.ok, false);
  assert.equal(badUtf8.response.status, 400);
  assert.equal((await badUtf8.response.json()).error.code, "invalid_json");

  const oversized = await readBoundedJsonOrResponse(
    new Request("https://paperboy.test/api", {
      body: JSON.stringify({ data: "a".repeat(2048) }),
      method: "POST",
    }),
    { maxBytes: 1024 },
  );
  assert.equal(oversized.ok, false);
  assert.equal(oversized.response.status, 413);
  assert.equal(oversized.response.headers.get("cache-control"), "no-store");
  assert.equal(oversized.response.headers.get("x-content-type-options"), "nosniff");
  assert.equal((await oversized.response.json()).error.code, "payload_too_large");

  // readBoundedBytes returns exact bytes within cap and rejects chunked overflow.
  const okBytes = await readBoundedBytes(
    new Request("https://paperboy.test/api/mcp", {
      body: new Uint8Array([1, 2, 3, 4]),
      method: "POST",
    }),
    { maxBytes: 4 },
  );
  assert.deepEqual([...okBytes], [1, 2, 3, 4]);
  await assert.rejects(
    readBoundedBytes(
      new Request("https://paperboy.test/api/mcp", {
        body: new ReadableStream({
          pull(controller) {
            controller.enqueue(new Uint8Array(64));
          },
        }),
        duplex: "half",
        method: "POST",
      }),
      { maxBytes: 100 },
    ),
    (error) => error instanceof RequestJsonError && error.code === "TOO_LARGE",
  );
});

test("HTTP handlers return 413 payload_too_large before calling services when JSON exceeds cap", async () => {
  const hugePayload = JSON.stringify({
    url: `https://hooks.example.com/${"a".repeat(MAX_CONTROL_JSON_BYTES)}`,
  });
  let serviceCalled = false;

  const webhookRes = await handleCreateWebhookRequest(
    new Request("https://paperboy.test/api/v1/webhooks", {
      body: hugePayload,
      headers: { "content-type": "application/json" },
      method: "POST",
    }),
    {
      authenticate: async () => principal,
      services: {
        create: async () => {
          serviceCalled = true;
          throw new Error("must not be called");
        },
      },
    },
  );
  assert.equal(webhookRes.status, 413);
  assert.equal((await webhookRes.json()).error.code, "payload_too_large");
  assert.equal(serviceCalled, false);

  const shareRes = await handleShareEmailRequest(
    new Request("https://paperboy.test/api/v1/emails/1/share", {
      body: hugePayload,
      method: "POST",
    }),
    "33333333-3333-4333-8333-333333333333",
    {
      authenticate: async () => principal,
      services: {
        share: async () => {
          serviceCalled = true;
          throw new Error("must not be called");
        },
      },
    },
  );
  assert.equal(shareRes.status, 413);
  assert.equal(serviceCalled, false);

  const broadcastSendRes = await handleSendBroadcastRequest(
    new Request("https://paperboy.test/api/v1/broadcasts/1/send", {
      body: hugePayload,
      method: "POST",
    }),
    "44444444-4444-4444-8444-444444444444",
    {
      authenticate: async () => principal,
      services: {
        send: async () => {
          serviceCalled = true;
          throw new Error("must not be called");
        },
      },
    },
  );
  assert.equal(broadcastSendRes.status, 413);
  assert.equal(serviceCalled, false);
});

test("a body means the same however it arrives and whatever is in it", async () => {
  let seed = 7;
  const random = (below) => {
    seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
    return Math.floor((seed / 2_147_483_648) * below);
  };
  const parts = ["plain ", "é", "’", "🎉", "李", "\\n", "\\\\", '\\"', "\\u2019", "\ufeff", "\\’", "\\🎉", "\\", "x".repeat(40), "\u2028"];
  let refused = 0;
  for (let run = 0; run < 3_000; run += 1) {
    const inside = Array.from({ length: random(12) }, () => parts[random(parts.length)]).join("");
    const text = `{"a":"${inside}","b":"${"y".repeat(random(3) * 60)}"}`;
    let expected;
    try {
      expected = JSON.parse(text);
    } catch {
      refused += 1;
    }
    const bytes = new TextEncoder().encode(text);
    let at = 0;
    const body = new ReadableStream({
      pull(controller) {
        if (at >= bytes.length) return controller.close();
        const next = at + 1 + random(9);
        controller.enqueue(bytes.slice(at, next));
        at = next;
      },
    });
    const read = readBoundedJson(new Request("https://paperboy.test", { body, duplex: "half", method: "POST" }), { maxBytes: 9_999 });
    if (expected) assert.deepEqual(await read, expected, text);
    else await assert.rejects(read, { code: "INVALID_JSON" }, text);
  }
  assert.ok(refused > 500 && refused < 2_500, `${refused} were not JSON`);
});
