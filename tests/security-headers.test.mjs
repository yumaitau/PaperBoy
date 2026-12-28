import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { withContentSecurityPolicy, withSecurityHeaders } from "../src/lib/security-headers.ts";

test("withSecurityHeaders adds baseline hardening headers and HSTS on HTTPS", async () => {
  const response = withSecurityHeaders(
    new Request("https://paperboy.example/app"),
    new Response("ok", {
      headers: { "Content-Type": "text/plain" },
      status: 200,
    }),
  );

  assert.equal(response.status, 200);
  assert.equal(await response.text(), "ok");
  assert.equal(response.headers.get("x-content-type-options"), "nosniff");
  assert.equal(response.headers.get("x-frame-options"), "DENY");
  assert.equal(
    response.headers.get("referrer-policy"),
    "strict-origin-when-cross-origin",
  );
  assert.match(response.headers.get("permissions-policy") ?? "", /camera=\(\)/);
  assert.doesNotMatch(
    response.headers.get("permissions-policy") ?? "",
    /publickey-credentials/,
  );
  assert.equal(
    response.headers.get("strict-transport-security"),
    "max-age=31536000; includeSubDomains",
  );
});

test("withSecurityHeaders omits HSTS on HTTP and preserves route overrides and Set-Cookie", () => {
  const upstreamHeaders = new Headers({
    Location: "https://target.example/page",
    "Referrer-Policy": "no-referrer",
  });
  upstreamHeaders.append("Set-Cookie", "a=1; Path=/; HttpOnly");
  upstreamHeaders.append("Set-Cookie", "b=2; Path=/; HttpOnly");

  const response = withSecurityHeaders(
    new Request("http://127.0.0.1:3000/c/sig"),
    new Response(null, {
      headers: upstreamHeaders,
      status: 302,
    }),
  );

  assert.equal(response.status, 302);
  assert.equal(response.headers.get("referrer-policy"), "no-referrer");
  assert.equal(response.headers.get("strict-transport-security"), null);
  assert.equal(response.headers.get("x-content-type-options"), "nosniff");
  assert.deepEqual(response.headers.getSetCookie(), [
    "a=1; Path=/; HttpOnly",
    "b=2; Path=/; HttpOnly",
  ]);
});

test("withSecurityHeaders handles null-body and WebSocket responses safely", () => {
  const noContent = withSecurityHeaders(
    new Request("https://paperboy.example/api/v1/test"),
    new Response(null, { status: 204 }),
  );
  assert.equal(noContent.status, 204);
  assert.equal(noContent.headers.get("x-frame-options"), "DENY");

  const wsResponse = new Response(null, { status: 200 });
  Object.defineProperty(wsResponse, "webSocket", { value: {} });
  assert.equal(
    withSecurityHeaders(
      new Request("https://paperboy.example/ws"),
      wsResponse,
    ),
    wsResponse,
  );
});

test("withSecurityHeaders keeps the address of token-bearing public paths from other sites", () => {
  // Without any referrer, a form that is sent before the scripts are there is refused.
  for (const [path, policy = "no-referrer"] of [
    ["/share/pbshare_v1.tok.sig"],
    ["/invite/11111111-1111-4111-8111-111111111111", "same-origin"],
    ["/unsubscribe?token=secret", "same-origin"],
    ["/api/v1/attachments/download?token=secret"],
    ["/api/v1/shared/pbshare_v1.tok.sig"],
    ["/o/11111111-1111-4111-8111-111111111111/sig.gif"],
    ["/c/11111111-1111-4111-8111-111111111111/sig?u=https://example.com"],
  ]) {
    const response = withSecurityHeaders(
      new Request(`https://paperboy.example${path}`),
      new Response("ok", { status: 200 }),
    );
    assert.equal(
      response.headers.get("referrer-policy"),
      policy,
      `expected ${policy} for ${path}`,
    );
    assert.equal(
      response.headers.get("cache-control"),
      "no-store",
      `expected no-store for ${path}`,
    );
  }

  // Unrelated paths keep the baseline referrer policy.
  for (const path of ["/app", "/api/v1/emails", "/shared-notes", "/unsubscribed"]) {
    const response = withSecurityHeaders(
      new Request(`https://paperboy.example${path}`),
      new Response("ok", { status: 200 }),
    );
    assert.equal(
      response.headers.get("referrer-policy"),
      "strict-origin-when-cross-origin",
      `expected baseline policy for ${path}`,
    );
    assert.equal(response.headers.get("cache-control"), null);
  }
});

test("each page gets a policy with a code of its own, and nothing else does", async () => {
  const visit = (type, own) => {
    const request = withContentSecurityPolicy(
      new Request("https://paperboy.example/app", {
        body: "kept",
        headers: { "Content-Security-Policy": "script-src 'nonce-chosen-by-the-client'", Cookie: "a=b" },
        method: "POST",
      }),
    );
    const response = withSecurityHeaders(
      request,
      new Response("ok", {
        headers: { "Content-Type": type, ...(own ? { "Content-Security-Policy": own } : {}) },
      }),
    );
    return { policy: response.headers.get("content-security-policy"), request };
  };
  const first = visit("text/html; charset=utf-8");
  // The framework reads the code from the request, so the two have to agree.
  assert.equal(first.request.headers.get("content-security-policy"), first.policy);
  assert.equal(first.request.headers.get("cookie"), "a=b");
  assert.equal(await first.request.text(), "kept");
  assert.match(first.policy, /script-src 'self' 'nonce-[A-Za-z0-9+/]{22}==';/);
  assert.doesNotMatch(first.policy, /chosen-by-the-client|script-src[^;]*(?:unsafe|strict-dynamic|http)/);
  assert.notEqual(visit("text/html").policy, visit("text/html").policy);

  assert.equal(visit("application/json").policy, null);
  assert.equal(visit("text/html", "default-src 'none'").policy, "default-src 'none'");
});

test("worker fetch handler applies withSecurityHeaders to all HTTP responses", async () => {
  const source = await readFile(
    new URL("../worker/index.ts", import.meta.url),
    "utf8",
  );
  assert.match(source, /return\s+withSecurityHeaders\(request,\s*response\)/);
  assert.match(source, /const request = withContentSecurityPolicy\(received\)/);
});

test("signed share and attachment URLs require HTTPS outside non-production loopback", async () => {
  const {
    ShareConfigurationError,
    resolveShareOrigin,
    signMessageAttachmentDownloadUrl,
  } = await import("../src/lib/message-sharing.ts");
  const prevSecret = process.env.PAPERBOY_SHARE_SIGNING_KEY;
  const prevNodeEnv = process.env.NODE_ENV;
  const prevPublicUrl = process.env.PAPERBOY_PUBLIC_URL;
  const prevAuthUrl = process.env.BETTER_AUTH_URL;
  process.env.PAPERBOY_SHARE_SIGNING_KEY = Buffer.from("k".repeat(32)).toString("base64");
  try {
    const okHttps = signMessageAttachmentDownloadUrl({
      attachmentId: "33333333-3333-4333-8333-333333333333",
      baseUrl: "https://paperboy.example",
      messageId: "22222222-2222-4222-8222-222222222222",
    });
    assert.ok(okHttps.url.startsWith("https://paperboy.example/api/v1/attachments/download?token="));

    const okLoopback = signMessageAttachmentDownloadUrl({
      attachmentId: "33333333-3333-4333-8333-333333333333",
      baseUrl: "http://127.0.0.1:3000",
      messageId: "22222222-2222-4222-8222-222222222222",
    });
    assert.ok(okLoopback.url.startsWith("http://127.0.0.1:3000/api/v1/attachments/download?token="));

    assert.throws(
      () =>
        signMessageAttachmentDownloadUrl({
          attachmentId: "33333333-3333-4333-8333-333333333333",
          baseUrl: "http://paperboy.example",
          messageId: "22222222-2222-4222-8222-222222222222",
        }),
      ShareConfigurationError,
    );

    // resolveShareOrigin prefers configured PAPERBOY_PUBLIC_URL / BETTER_AUTH_URL over request Host.
    process.env.PAPERBOY_PUBLIC_URL = "https://configured.example";
    process.env.BETTER_AUTH_URL = "https://auth.example";
    assert.equal(resolveShareOrigin("https://spoofed-host.example"), "https://configured.example");

    // Invalid explicit PAPERBOY_PUBLIC_URL fails closed rather than falling back to BETTER_AUTH_URL or Host.
    process.env.PAPERBOY_PUBLIC_URL = "http://insecure.example";
    assert.throws(() => resolveShareOrigin("https://spoofed-host.example"), ShareConfigurationError);

    delete process.env.PAPERBOY_PUBLIC_URL;
    assert.equal(resolveShareOrigin("https://spoofed-host.example"), "https://auth.example");

    // Unconfigured fallback works in non-production, but fails closed in production.
    delete process.env.BETTER_AUTH_URL;
    assert.equal(resolveShareOrigin("http://127.0.0.1:3000"), "http://127.0.0.1:3000");

    process.env.NODE_ENV = "production";
    assert.throws(() => resolveShareOrigin("https://spoofed-host.example"), ShareConfigurationError);
    assert.throws(
      () =>
        signMessageAttachmentDownloadUrl({
          attachmentId: "33333333-3333-4333-8333-333333333333",
          baseUrl: "http://127.0.0.1:3000",
          messageId: "22222222-2222-4222-8222-222222222222",
        }),
      ShareConfigurationError,
    );
  } finally {
    if (prevSecret === undefined) delete process.env.PAPERBOY_SHARE_SIGNING_KEY;
    else process.env.PAPERBOY_SHARE_SIGNING_KEY = prevSecret;
    if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = prevNodeEnv;
    if (prevPublicUrl === undefined) delete process.env.PAPERBOY_PUBLIC_URL;
    else process.env.PAPERBOY_PUBLIC_URL = prevPublicUrl;
    if (prevAuthUrl === undefined) delete process.env.BETTER_AUTH_URL;
    else process.env.BETTER_AUTH_URL = prevAuthUrl;
  }
});
