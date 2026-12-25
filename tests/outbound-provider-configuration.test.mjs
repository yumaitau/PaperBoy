import assert from "node:assert/strict";
import test from "node:test";
import {
  cloudflareEmailSenderDomains,
  OutboundProviderConfigurationError,
  organizationAwsSesVariable,
  organizationProviderSecretVariable,
  providerConfigurationErrorMessage,
  providerRuntimeStatus,
  requireProviderConfigured,
} from "../src/lib/outbound-provider-configuration.ts";

const orgId = "11111111-1111-4111-8111-111111111111";

test("SMTP credentials resolve from an organization secret before the default", () => {
  const scoped = organizationProviderSecretVariable(orgId, "smtp");
  const status = providerRuntimeStatus({
    environment: {
      [scoped]: "smtp://user:test-token@mail.example.com:587",
      SMTP_URL: "smtp://user:secret@mail.example.net:587",
    },
    orgId,
    provider: "smtp",
  });

  assert.deepEqual(status, {
    configured: true,
    credentialScope: "organization",
    state: "ready",
  });
  assert.equal(JSON.stringify(status).includes("secret"), false);
});

test("Cloudflare Email requires its API-token SMTP endpoint", () => {
  const cloudflareUrl =
    "smtps://api_token:test-token@smtp.mx.cloudflare.net:465";
  assert.deepEqual(
    providerRuntimeStatus({
      environment: { CLOUDFLARE_EMAIL_SMTP_URL: cloudflareUrl },
      orgId,
      provider: "cloudflare-email",
    }),
    {
      configured: true,
      credentialScope: "operator-default",
      state: "ready",
    },
  );
  assert.deepEqual(
    providerRuntimeStatus({
      environment: { SMTP_URL: cloudflareUrl },
      orgId,
      provider: "cloudflare-email",
    }),
    {
      configured: true,
      credentialScope: "operator-default",
      state: "ready",
    },
  );
  const scoped = organizationProviderSecretVariable(
    orgId,
    "cloudflare-email",
  );
  assert.deepEqual(
    providerRuntimeStatus({
      environment: {
        CLOUDFLARE_EMAIL_SMTP_URL: "smtp://mail.example.com",
        [scoped]: cloudflareUrl,
      },
      orgId,
      provider: "cloudflare-email",
    }),
    {
      configured: true,
      credentialScope: "organization",
      state: "ready",
    },
  );
  assert.equal(
    providerRuntimeStatus({
      environment: { CLOUDFLARE_EMAIL_SMTP_URL: "smtp://mail.example.com" },
      orgId,
      provider: "cloudflare-email",
    }).state,
    "configuration-invalid",
  );
  assert.equal(
    providerRuntimeStatus({
      environment: { SMTP_URL: `${cloudflareUrl}\n` },
      orgId,
      provider: "cloudflare-email",
    }).state,
    "credentials-missing",
  );
  assert.deepEqual(
    cloudflareEmailSenderDomains({
      PAPERBOY_CLOUDFLARE_EMAIL_SENDER_DOMAINS:
        "Example.com, example.com, bad\ndomain.example, https://bad.example, 127.0.0.1, mail.example.org. ",
    }),
    ["example.com", "mail.example.org"],
  );
  // Malformed PAPERBOY_BOUNCE_ADDRESS reports configuration-invalid for SMTP rather than ready.
  assert.equal(
    providerRuntimeStatus({
      environment: {
        PAPERBOY_BOUNCE_ADDRESS: "Display Name <bounces@example.com>",
        SMTP_URL: "smtp://user:test-token@mail.example.com:587",
      },
      orgId,
      provider: "smtp",
    }).state,
    "configuration-invalid",
  );
});

test("missing credentials and unavailable adapters fail closed without secret values", () => {
  for (const [provider, code] of [
    ["smtp", "CREDENTIALS_MISSING"],
    ["aws-ses", "CREDENTIALS_MISSING"],
    ["azure-email", "ADAPTER_UNAVAILABLE"],
  ]) {
    assert.throws(
      () => requireProviderConfigured({ environment: {}, orgId, provider }),
      (error) => {
        assert.ok(error instanceof OutboundProviderConfigurationError);
        assert.equal(error.code, code);
        assert.equal(providerConfigurationErrorMessage(error).includes("secret-value"), false);
        return true;
      },
    );
  }
});

test("Amazon SES resolves per-organization region and access-key credentials", () => {
  const environment = {
    [organizationAwsSesVariable(orgId, "ACCESS_KEY_ID")]:
      "TESTSESACCESSKEY01",
    [organizationAwsSesVariable(orgId, "CONFIGURATION_SET")]:
      "paperboy-events",
    [organizationAwsSesVariable(orgId, "REGION")]: "ap-southeast-2",
    [organizationAwsSesVariable(orgId, "SECRET_ACCESS_KEY")]:
      "fixture-secret-access-key",
    [organizationAwsSesVariable(orgId, "SNS_TOPIC_ARN")]:
      "arn:aws:sns:ap-southeast-2:123456789012:paperboy-ses-events",
    AWS_SES_ACCESS_KEY_ID: "TESTSESDEFAULTKEY01",
    AWS_SES_REGION: "us-east-1",
    AWS_SES_SECRET_ACCESS_KEY: "operator-default-secret",
  };
  const status = providerRuntimeStatus({
    environment,
    orgId,
    provider: "aws-ses",
  });

  assert.deepEqual(status, {
    configured: true,
    credentialScope: "organization",
    state: "ready",
  });
  assert.equal(JSON.stringify(status).includes("fixture-secret"), false);
});

test("Amazon SES supports an organization IAM role and rejects partial keys", () => {
  assert.deepEqual(
    providerRuntimeStatus({
      environment: {
        [organizationAwsSesVariable(orgId, "REGION")]: "us-gov-west-1",
        [organizationAwsSesVariable(orgId, "ROLE_ARN")]:
          "arn:aws-us-gov:iam::123456789012:role/paperboy-ses",
      },
      orgId,
      provider: "aws-ses",
    }),
    {
      configured: true,
      credentialScope: "organization",
      state: "ready",
    },
  );
  assert.equal(
    providerRuntimeStatus({
      environment: {
        [organizationAwsSesVariable(orgId, "ACCESS_KEY_ID")]:
          "TESTSESACCESSKEY01",
        [organizationAwsSesVariable(orgId, "REGION")]: "us-east-1",
      },
      orgId,
      provider: "aws-ses",
    }).state,
    "configuration-invalid",
  );
});

test("environment outbound router bounds its adapter cache cleanly across orgs", async () => {
  const { createEnvironmentOutboundRouter } = await import(
    "../src/lib/outbound-provider-runtime.ts"
  );
  const sent = [];
  const router = createEnvironmentOutboundRouter({
    environment: {
      PAPERBOY_CLOUDFLARE_EMAIL_SENDER_DOMAINS: "example.com",
    },
    maxCachedAdapters: 2,
    runtime: {
      emailBinding: {
        async send(message) {
          sent.push(message.from);
        },
      },
    },
  });
  try {
    for (const org of [
      "11111111-1111-4111-8111-111111111111",
      "22222222-2222-4222-8222-222222222222",
      "33333333-3333-4333-8333-333333333333",
    ]) {
      await router.send({
        attachments: [],
        bcc: [],
        cc: [],
        deliveryMode: "live",
        from: "sender@example.com",
        headers: {},
        html: null,
        id: crypto.randomUUID(),
        orgId: org,
        provider: "cloudflare-email",
        replyTo: [],
        subject: "Hi",
        tags: [],
        text: "Hello",
        to: ["reader@example.net"],
      });
    }
    assert.equal(sent.length, 3);
  } finally {
    router.close();
  }

  // NaN maxCachedAdapters must fall back to the bounded default instead of disabling eviction.
  const nanRouter = createEnvironmentOutboundRouter({
    environment: {
      PAPERBOY_CLOUDFLARE_EMAIL_SENDER_DOMAINS: "example.com",
    },
    maxCachedAdapters: Number.NaN,
    runtime: {
      emailBinding: {
        async send() {},
      },
    },
  });
  try {
    await nanRouter.send({
      attachments: [],
      bcc: [],
      cc: [],
      deliveryMode: "live",
      from: "sender@example.com",
      headers: {},
      html: null,
      id: crypto.randomUUID(),
      orgId,
      provider: "cloudflare-email",
      replyTo: [],
      subject: "Hi",
      tags: [],
      text: "Hello",
      to: ["reader@example.net"],
    });
  } finally {
    nanRouter.close();
  }
});
