import assert from "node:assert/strict";
import test from "node:test";
import { AuthorizationError } from "../src/lib/authorization.ts";
import {
  OpenTrackingConfigurationError,
  OpenTrackingSettingsError,
} from "../src/lib/open-tracking-core.ts";
import {
  handleGetOpenTrackingRequest,
  handleOpenTrackingPixelRequest,
  handleUpdateOpenTrackingRequest,
} from "../src/lib/open-tracking-http.ts";

const principal = {
  actorUserId: "open-tracking-admin",
  apiKeyId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  environment: "live",
  orgId: "11111111-1111-4111-8111-111111111111",
};
const settings = {
  enabled: false,
  updatedAt: new Date("2026-08-24T01:02:03.456Z"),
};

function request(method = "GET", body) {
  return new Request("https://paperboy.test/api/v1/open-tracking", {
    body: body === undefined ? undefined : JSON.stringify(body),
    headers: { Authorization: "Bearer test", "Content-Type": "application/json" },
    method,
  });
}

test("open-tracking REST reads and updates the authenticated organization", async () => {
  const calls = [];
  const dependencies = {
    authenticate: async () => principal,
    services: {
      get: async (received) => {
        calls.push(["get", received]);
        return settings;
      },
      update: async (received, payload) => {
        calls.push(["update", received, payload]);
        return { ...settings, enabled: true };
      },
    },
  };
  const get = await handleGetOpenTrackingRequest(request(), dependencies);
  const patch = await handleUpdateOpenTrackingRequest(
    request("PATCH", { enabled: true }),
    dependencies,
  );
  assert.equal(get.status, 200);
  assert.deepEqual(await get.json(), {
    enabled: false,
    protocol_time_zone: "UTC",
    updated_at: "2026-08-24T01:02:03.456Z",
  });
  assert.equal((await patch.json()).enabled, true);
  assert.deepEqual(calls, [
    ["get", principal],
    ["update", principal, { enabled: true }],
  ]);
});

test("open-tracking REST returns explicit auth, validation, and configuration errors", async () => {
  const unauthorized = await handleGetOpenTrackingRequest(request(), {
    authenticate: async () => null,
    services: { get: async () => settings, update: async () => settings },
  });
  const cases = [
    [new AuthorizationError("openTracking.manage"), 403, "forbidden"],
    [
      new OpenTrackingSettingsError("VALIDATION_ERROR", [
        { field: "enabled", message: "Must be true or false." },
      ]),
      422,
      "validation_error",
    ],
    [new OpenTrackingConfigurationError(), 503, "open_tracking_unavailable"],
  ];
  assert.equal(unauthorized.status, 401);
  assert.match(unauthorized.headers.get("WWW-Authenticate"), /Bearer/);
  for (const [error, status, code] of cases) {
    const response = await handleUpdateOpenTrackingRequest(
      request("PATCH", { enabled: true }),
      {
        authenticate: async () => principal,
        services: {
          get: async () => settings,
          update: async () => {
            throw error;
          },
        },
      },
    );
    assert.equal(response.status, status);
    assert.equal((await response.json()).error.code, code);
  }
  const missingReadScope = await handleGetOpenTrackingRequest(request(), {
    authenticate: async () => ({ ...principal, scopes: ["messages.read"] }),
    services: { get: async () => settings, update: async () => settings },
  });
  assert.equal(missingReadScope.status, 403);
  assert.equal((await missingReadScope.json()).error.code, "forbidden");
});

test("tracking pixel response is identical and uncacheable for valid and invalid hits", async () => {
  const calls = [];
  const dependencies = {
    record: async (input) => {
      calls.push(input);
      return calls.length === 1;
    },
  };
  const input = {
    messageId: "11111111-1111-4111-8111-111111111111",
    signature: "signature",
  };
  const first = await handleOpenTrackingPixelRequest(input, dependencies);
  const second = await handleOpenTrackingPixelRequest(input, dependencies);
  const [firstBytes, secondBytes] = await Promise.all([
    first.arrayBuffer(),
    second.arrayBuffer(),
  ]);

  assert.equal(first.status, 200);
  assert.equal(first.headers.get("Content-Type"), "image/gif");
  assert.match(first.headers.get("Cache-Control"), /no-store/);
  assert.equal(first.headers.get("Cross-Origin-Resource-Policy"), "cross-origin");
  assert.equal(first.headers.get("Referrer-Policy"), "no-referrer");
  assert.equal(first.headers.has("Set-Cookie"), false);
  assert.deepEqual(Buffer.from(firstBytes), Buffer.from(secondBytes));
  assert.equal(calls.length, 2);
});

test("open-tracking PATCH cancels request bodies on early 401/403 and tracking/inbound validators cap issues at 100", async () => {
  const { parseUpdateOpenTrackingInput, verifyOpenTrackingSignature } = await import(
    "../src/lib/open-tracking-core.ts"
  );
  const {
    ClickTrackingError,
    parseUpdateDomainClickTrackingInput,
    verifyClickTrackingSignature,
  } = await import("../src/lib/click-tracking-core.ts");
  const { parseInboundEmailInput } = await import("../src/lib/inbound-core.ts");
  const { EmailError } = await import("../src/lib/email-core.ts");

  const makeTrackedPatch = () => {
    let cancelled = false;
    const req = new Request("https://paperboy.test/api/v1/open-tracking", {
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('{"enabled":true}'));
        },
        cancel() {
          cancelled = true;
        },
      }),
      duplex: "half",
      headers: { "Content-Type": "application/json" },
      method: "PATCH",
    });
    return { req, wasCancelled: () => cancelled };
  };

  const unauth = makeTrackedPatch();
  const res401 = await handleUpdateOpenTrackingRequest(unauth.req, {
    authenticate: async () => null,
    services: { get: async () => settings, update: async () => settings },
  });
  assert.equal(res401.status, 401);
  assert.equal(unauth.wasCancelled(), true);

  const forbidden = makeTrackedPatch();
  const res403 = await handleUpdateOpenTrackingRequest(forbidden.req, {
    authenticate: async () => ({ ...principal, scopes: ["openTracking.read"] }),
    services: { get: async () => settings, update: async () => settings },
  });
  assert.equal(res403.status, 403);
  assert.equal(forbidden.wasCancelled(), true);

  const manyExtras = Object.fromEntries(
    Array.from({ length: 150 }, (_, index) => [`extra_${index}`, index]),
  );
  assert.throws(
    () => parseUpdateOpenTrackingInput({ enabled: true, ...manyExtras }),
    (error) =>
      error instanceof OpenTrackingSettingsError &&
      error.code === "VALIDATION_ERROR" &&
      error.issues.length === 100,
  );
  assert.throws(
    () => parseUpdateDomainClickTrackingInput({ enabled: true, ...manyExtras }),
    (error) =>
      error instanceof ClickTrackingError &&
      error.code === "VALIDATION_ERROR" &&
      error.issues.length === 100,
  );
  const badRecipients = Array.from({ length: 100 }, () => "not-an-email");
  await assert.rejects(
    () =>
      parseInboundEmailInput({
        from: "bad",
        to: badRecipients,
        cc: badRecipients,
        bcc: badRecipients,
      }),
    (error) =>
      error instanceof EmailError &&
      error.code === "VALIDATION_ERROR" &&
      error.issues.length === 100,
  );
  assert.equal(
    verifyOpenTrackingSignature({ messageId: null, signature: "abc" }),
    false,
  );
  assert.equal(
    verifyClickTrackingSignature({
      messageId: "11111111-1111-4111-8111-111111111111",
      signature: null,
      targetUrl: "https://example.com",
    }),
    false,
  );
});
