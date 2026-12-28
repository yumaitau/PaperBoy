import { afterEach, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import {
  cloudflareEmailDeliveryError,
  createCloudflareEmailAdapter,
} from "../src/lib/cloudflare-email-adapter";
import {
  DeliveryProviderError,
  prepareCloudflareEmailMessage,
} from "../src/lib/email-delivery";
import {
  OutboundProviderConfigurationError,
  providerConfigurationErrorMessage,
  startingProvider,
  providerRuntimeStatus,
  requireProviderConfigured,
} from "../src/lib/outbound-provider-configuration";
import {
  createConfiguredOutboundProvider,
  createEnvironmentOutboundRouter,
} from "../src/lib/outbound-provider-runtime";
import type { OutboundDeliveryMessage } from "../src/lib/outbound-provider-core";
import { OutboundDeliveryError } from "../src/lib/worker-core";
import type { CloudflareEmailBuilder } from "../src/lib/workers-runtime";

const orgId = "11111111-1111-4111-8111-111111111111";
const cloudflareSmtp = { CLOUDFLARE_EMAIL_SMTP_URL: "smtps://api_token:test-token@smtp.mx.cloudflare.net:465" };

function fakeBinding(behaviour: (message: CloudflareEmailBuilder) => Promise<{ messageId: string }> =
  async () => ({ messageId: "cf-message-1" })) {
  const calls: CloudflareEmailBuilder[] = [];
  return {
    binding: {
      async send(message: CloudflareEmailBuilder) {
        calls.push(message);
        return behaviour(message);
      },
    },
    calls,
  };
}

function bindingError(code: string) {
  return Object.assign(new Error(`${code}: provider said no`), { code });
}

function message(overrides: Partial<OutboundDeliveryMessage> = {}): OutboundDeliveryMessage {
  return {
    attachments: [],
    attemptCount: 1,
    deliveryMode: "live",
    environment: "live",
    from: "PaperBoy <news@example.com>",
    html: "<p>Hello <img src=\"cid:logo\"></p>",
    id: "22222222-2222-4222-8222-222222222222",
    orgId,
    provider: "cloudflare-email",
    subject: "Binding send",
    text: "Hello",
    to: ["reader@example.net"],
    ...overrides,
  };
}

afterEach(() => {
  delete (globalThis as { __PAPERBOY_ENV__?: unknown }).__PAPERBOY_ENV__;
});

test("binding adapter sends the structured builder with raw attachment bytes and headers", async () => {
  const fake = fakeBinding();
  const adapter = createCloudflareEmailAdapter({ binding: fake.binding });
  const pdf = Buffer.from("%PDF-1.7 fixture");
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
  const result = await adapter.send(message({
    attachments: [
      { content: pdf, contentType: "application/pdf", filename: "invoice.pdf" },
      { content: png, contentId: "logo", contentType: "image/png", filename: "logo.png" },
    ],
    bcc: ["audit@example.org"],
    cc: ["manager@example.net"],
    headers: { "List-Unsubscribe": "<https://example.com/u>" },
    replyTo: ["support@example.com"],
  }));

  expect(result).toEqual({ providerMessageId: "cf-message-1" });
  expect(fake.calls).toHaveLength(1);
  const sent = fake.calls[0];
  expect(sent).toMatchObject({
    bcc: ["audit@example.org"],
    cc: ["manager@example.net"],
    from: { email: "news@example.com", name: "PaperBoy" },
    headers: {
      "List-Unsubscribe": "<https://example.com/u>",
      "X-PaperBoy-Message-ID": "22222222-2222-4222-8222-222222222222",
    },
    html: "<p>Hello <img src=\"cid:logo\"></p>",
    replyTo: "support@example.com",
    subject: "Binding send",
    text: "Hello",
    to: ["reader@example.net"],
  });
  expect(sent.attachments).toEqual([
    { content: pdf, disposition: "attachment", filename: "invoice.pdf", type: "application/pdf" },
    { content: png, contentId: "logo", disposition: "inline", filename: "logo.png", type: "image/png" },
  ]);
  // Bytes are passed through, not Base64-encoded strings.
  expect(Buffer.isBuffer(sent.attachments![0].content)).toBe(true);

  // Case-insensitive override prevents duplicate X-PaperBoy-Message-ID headers.
  await adapter.send(message({
    headers: {
      "X-Custom": "keep",
      "x-paperboy-message-id": "spoofed-id",
    },
  }));
  expect(fake.calls[1]?.headers).toEqual({
    "X-Custom": "keep",
    "X-PaperBoy-Message-ID": "22222222-2222-4222-8222-222222222222",
  });
});

test("a refused header is named as the cause", () => {
  for (const code of ["E_HEADER_NOT_ALLOWED", "E_HEADER_USE_API_FIELD"]) {
    const failure = cloudflareEmailDeliveryError(bindingError(code), new Date());
    expect(failure).toMatchObject({ code: `cloudflare_${code.toLowerCase()}`, retryable: false });
    expect(failure.reason).toContain("rejected a custom header");
  }
});

test("binding adapter omits absent optional fields", async () => {
  const fake = fakeBinding();
  await createCloudflareEmailAdapter({ binding: fake.binding }).send(message({ html: null }));
  const sent = fake.calls[0];
  expect("html" in sent).toBe(false);
  expect("cc" in sent).toBe(false);
  expect("bcc" in sent).toBe(false);
  expect("replyTo" in sent).toBe(false);
  expect("attachments" in sent).toBe(false);
  expect(sent.text).toBe("Hello");
});

test("binding errors become retryable or permanent delivery errors", async () => {
  const now = new Date("2026-12-08T00:00:00.000Z");
  const cases: [string, boolean, boolean][] = [
    ["E_RATE_LIMIT_EXCEEDED", true, false],
    ["E_DAILY_LIMIT_EXCEEDED", true, false],
    ["E_INTERNAL_SERVER_ERROR", true, true],
    ["E_NOT_READY", true, true],
    ["E_DELIVERY_FAILED", false, true],
    ["E_SENDER_DOMAIN_NOT_CONFIGURED", false, true],
    ["E_RECIPIENT_SUPPRESSED", false, true],
    ["E_VALIDATION_ERROR", false, true],
    ["E_HEADER_NOT_ALLOWED", false, true],
  ];
  for (const [code, retryable, consumeAttempt] of cases) {
    const fake = fakeBinding(async () => {
      throw bindingError(code);
    });
    const adapter = createCloudflareEmailAdapter({ binding: fake.binding, now: () => now });
    const error = await adapter.send(message()).catch((caught) => caught);
    expect(error).toBeInstanceOf(OutboundDeliveryError);
    expect(error.code).toBe(`cloudflare_${code.toLowerCase()}`);
    expect(error.retryable).toBe(retryable);
    expect(error.consumeAttempt).toBe(consumeAttempt);
    expect(error.reason.includes("provider said no")).toBe(false);
  }

  const rate = cloudflareEmailDeliveryError(bindingError("E_RATE_LIMIT_EXCEEDED"), now);
  expect(rate.retryAt!.getTime()).toBe(now.getTime() + 60_000);
  const daily = cloudflareEmailDeliveryError(bindingError("E_DAILY_LIMIT_EXCEEDED"), now);
  expect(daily.retryAt!.getTime()).toBe(now.getTime() + 3_600_000);

  // No provider code: the call itself failed, so retry.
  const network = cloudflareEmailDeliveryError(new TypeError("fetch failed"), now);
  expect(network.code).toBe("cloudflare_email_unavailable");
  expect(network.retryable).toBe(true);
});

test("binding adapter enforces 25 MiB total and 50 recipients before sending", async () => {
  const fake = fakeBinding();
  const adapter = createCloudflareEmailAdapter({ binding: fake.binding });

  // 6 MiB was over the old 5 MiB limit and is fine now.
  await adapter.send(message({
    attachments: [{ content: Buffer.alloc(6 * 1024 * 1024), contentType: "application/octet-stream", filename: "six.bin" }],
  }));
  expect(fake.calls).toHaveLength(1);

  await expect(adapter.send(message({
    attachments: [{ content: Buffer.alloc(25 * 1024 * 1024), contentType: "application/octet-stream", filename: "big.bin" }],
  }))).rejects.toMatchObject({ code: "provider_message_too_large", retryable: false });

  await expect(adapter.send(message({
    bcc: Array.from({ length: 30 }, (_, index) => `b${index}@example.net`),
    cc: Array.from({ length: 20 }, (_, index) => `c${index}@example.net`),
  }))).rejects.toMatchObject({ code: "provider_too_many_recipients", retryable: false });
  expect(fake.calls).toHaveLength(1);

  // The shared payload builder applies the same limits.
  expect(() => prepareCloudflareEmailMessage({
    attachments: [{ content: Buffer.alloc(25 * 1024 * 1024), contentType: "application/octet-stream", filename: "big.bin" }],
    from: "a@example.com", html: null, subject: "s", text: "t", to: ["b@example.net"],
  })).toThrow(DeliveryProviderError);
});

test("binding adapter rejects test-sink and other providers' messages", async () => {
  const fake = fakeBinding();
  const adapter = createCloudflareEmailAdapter({ binding: fake.binding });
  await expect(adapter.send(message({ deliveryMode: "test-sink" })))
    .rejects.toMatchObject({ code: "adapter_mode_mismatch" });
  await expect(adapter.send(message({ provider: "smtp" })))
    .rejects.toMatchObject({ code: "adapter_mode_mismatch" });
  expect(fake.calls).toHaveLength(0);
});

test("binding adapter keeps mapping Cloudflare email.sending events", async () => {
  const adapter = createCloudflareEmailAdapter({ binding: fakeBinding().binding });
  const payload = JSON.parse(await readFile(new URL("fixtures/providers/cloudflare-email-event.json", import.meta.url), "utf8"));
  const receivedAt = new Date("2026-08-24T01:02:03.000Z");
  expect(await adapter.mapEvent({ payload, receivedAt })).toEqual([]);
  const [bounced] = await adapter.mapEvent({
    payload: { ...payload, type: "cf.email.sending.message.bounced" },
    receivedAt,
  });
  expect(bounced).toMatchObject({ providerMessageId: "cloudflare-message-1", type: "bounced" });
});

test("cloudflare-email is ready from the EMAIL binding alone and routes through it", async () => {
  const fake = fakeBinding();
  const runtime = { emailBinding: fake.binding, workers: true };
  expect(providerRuntimeStatus({ environment: {}, orgId, provider: "cloudflare-email", runtime })).toEqual({
    configured: true,
    credentialScope: "operator-default",
    state: "ready",
  });
  const adapter = createConfiguredOutboundProvider({ environment: {}, orgId, provider: "cloudflare-email", runtime });
  await adapter.send(message());
  expect(fake.calls).toHaveLength(1);

  // The binding is found through the Worker env, like the D1 binding.
  (globalThis as { __PAPERBOY_ENV__?: unknown }).__PAPERBOY_ENV__ = { EMAIL: fake.binding };
  const router = createEnvironmentOutboundRouter({ environment: {}, runtime: { workers: true } });
  expect(await router.send(message())).toEqual({ providerMessageId: "cf-message-1" });
  expect(fake.calls).toHaveLength(2);
});

test("without the binding, cloudflare-email falls back to SMTP config off Workers", () => {
  const runtime = { emailBinding: null, workers: false };
  expect(providerRuntimeStatus({ environment: cloudflareSmtp, orgId, provider: "cloudflare-email", runtime }))
    .toEqual({ configured: true, credentialScope: "operator-default", state: "ready" });
  expect(providerRuntimeStatus({ environment: {}, orgId, provider: "cloudflare-email", runtime }).state)
    .toBe("credentials-missing");
  const adapter = createConfiguredOutboundProvider({ environment: cloudflareSmtp, orgId, provider: "cloudflare-email", runtime });
  expect(adapter.provider).toBe("cloudflare-email");
  adapter.close?.();
});

test("a new workspace starts on the first provider that can send here", () => {
  const smtp = { SMTP_TLS_MODE: "disabled", SMTP_URL: "smtp://127.0.0.1:1025" };
  const start = (environment: Record<string, string>, workers: boolean, bound: boolean) =>
    startingProvider({
      environment,
      orgId,
      runtime: { emailBinding: bound ? ({ send: async () => ({ messageId: "x" }) }) : null, workers },
    });
  expect(start(smtp, false, false)).toBe("smtp");
  expect(start({}, true, true)).toBe("cloudflare-email");
  expect(start(smtp, true, true)).toBe("cloudflare-email");
  expect(start({}, true, false)).toBe("smtp");
  expect(start({}, false, false)).toBe("smtp");
});

test("SMTP fails readiness on Workers with a clear configuration error", async () => {
  const runtime = { emailBinding: null, workers: true };
  const smtp = { SMTP_TLS_MODE: "disabled", SMTP_URL: "smtp://127.0.0.1:1025" };
  expect(providerRuntimeStatus({ environment: smtp, orgId, provider: "smtp", runtime })).toEqual({
    configured: false,
    credentialScope: "operator-default",
    state: "configuration-invalid",
  });
  expect(providerRuntimeStatus({ environment: cloudflareSmtp, orgId, provider: "cloudflare-email", runtime }).state)
    .toBe("configuration-invalid");
  const error = (() => {
    try {
      requireProviderConfigured({ environment: smtp, orgId, provider: "smtp", runtime });
    } catch (caught) {
      return caught as OutboundProviderConfigurationError;
    }
  })()!;
  expect(error).toBeInstanceOf(OutboundProviderConfigurationError);
  expect(error.code).toBe("CONFIGURATION_INVALID");

  // The router turns it into a permanent, non-secret delivery failure.
  const router = createEnvironmentOutboundRouter({ environment: smtp, runtime });
  const failure = await router.send(message({ provider: "smtp" })).catch((caught) => caught);
  expect(failure).toBeInstanceOf(OutboundDeliveryError);
  expect(failure.code).toBe("provider_configuration_error");
  expect(failure.retryable).toBe(false);
  expect(failure.reason.includes("127.0.0.1")).toBe(false);

  // Credentials that have gone missing may come back, so that email waits.
  const unconfigured = createEnvironmentOutboundRouter({
    environment: {},
    runtime: { emailBinding: null, workers: false },
  });
  const waiting = await unconfigured.send(message({ provider: "aws-ses" })).catch((caught) => caught);
  expect(waiting).toMatchObject({ code: "provider_configuration_error", retryable: true });

  // The operator-facing message names the Workers limitation when running there.
  const realNavigator = globalThis.navigator;
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: { userAgent: "Cloudflare-Workers" } });
  try {
    expect(providerConfigurationErrorMessage(error)).toMatch(/cannot run on Cloudflare Workers/);
  } finally {
    Object.defineProperty(globalThis, "navigator", { configurable: true, value: realNavigator });
  }
});
