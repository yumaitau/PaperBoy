import "./support/d1-test-env";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { installTestDatabase, type LocalDatabase } from "../src/db/local";
import { domainDkimKeys, domains, orgMembers, orgs, users } from "../src/db/schema";
import { AuthorizationError } from "../src/lib/authorization";
import {
  getOutboundProviderSettings,
  testOutboundProviderConnection,
  updateOutboundProviderSettings,
} from "../src/lib/outbound-providers";
import {
  OutboundProviderConfigurationError,
  organizationAwsSesVariable,
  providerAwsSesConfiguration,
} from "../src/lib/outbound-provider-configuration";

const { authorizeSendingDomain } = await import("../src/lib/domains");

let local: LocalDatabase;
beforeEach(() => {
  local = installTestDatabase();
});
afterEach(() => {
  local.close();
  delete (globalThis as { __PAPERBOY_ENV__?: unknown }).__PAPERBOY_ENV__;
});

const smtpEnvironment = { SMTP_TLS_MODE: "disabled", SMTP_URL: "smtp://127.0.0.1:1025" };
const cloudflareEnvironment = {
  CLOUDFLARE_EMAIL_SMTP_URL: "smtps://api_token:test-token@smtp.mx.cloudflare.net:465",
};

async function seed() {
  const { db } = local;
  const orgId = crypto.randomUUID();
  const domainId = crypto.randomUUID();
  const otherDomainId = crypto.randomUUID();
  const userId = `provider-user-${crypto.randomUUID()}`;
  const memberId = crypto.randomUUID();
  const domainName = `mail-${crypto.randomUUID()}.example.com`;
  await db.insert(orgs).values([
    { id: orgId, name: "Provider integration" },
    { id: crypto.randomUUID(), name: "Other" },
  ]);
  await db.insert(users).values([
    { email: `${crypto.randomUUID()}@example.com`, id: userId, name: "Provider operator" },
    { email: `${crypto.randomUUID()}@example.com`, id: memberId, name: "Member" },
  ]);
  await db.insert(orgMembers).values([
    { orgId, role: "admin", userId },
    { orgId, role: "member", userId: memberId },
  ]);
  const [other] = await db.select({ id: orgs.id }).from(orgs).where(eq(orgs.name, "Other"));
  await db.insert(domains).values([
    { id: domainId, name: domainName, orgId, status: "verified", verifiedAt: new Date() },
    { id: otherDomainId, name: "other.example.com", orgId: other.id },
  ]);
  await db.insert(domainDkimKeys).values({
    activatedAt: new Date(),
    dnsStatus: "matched",
    domainId,
    encryptedPrivateKey: "fixture-encrypted-private-key",
    publicKey: "fixture-public-key",
    selector: "pb20260824abcdef12",
    status: "active",
  });
  return { domainId, domainName, memberId, orgId, otherDomainId, userId };
}

test("provider settings snapshot org default and domain overrides for sending", async () => {
  const { domainId, domainName, memberId, orgId, otherDomainId, userId } = await seed();
  const authorize = (providerEnvironment: Record<string, string>) =>
    authorizeSendingDomain({ environment: "live", fromDomain: domainName, orgId, providerEnvironment });

  expect((await authorize(smtpEnvironment)).provider).toBe("smtp");

  await updateOutboundProviderSettings({
    actorUserId: userId,
    environment: cloudflareEnvironment,
    orgId,
    payload: { default_provider: "cloudflare-email" },
  });
  expect((await authorize(cloudflareEnvironment)).provider).toBe("cloudflare-email");

  await updateOutboundProviderSettings({
    actorUserId: userId,
    environment: smtpEnvironment,
    orgId,
    payload: { domain_overrides: [{ domain_id: domainId, provider: "smtp" }] },
  });
  expect((await authorize(smtpEnvironment)).provider).toBe("smtp");

  const settings = await getOutboundProviderSettings({ actorUserId: userId, environment: smtpEnvironment, orgId });
  expect(settings.defaultProvider).toBe("cloudflare-email");
  expect(settings.domains[0].overrideProvider).toBe("smtp");
  expect(settings.domains[0].effectiveProvider).toBe("smtp");
  expect(settings.updatedAt).toBeInstanceOf(Date);

  await updateOutboundProviderSettings({
    actorUserId: userId,
    orgId,
    payload: { domain_overrides: [{ domain_id: domainId, provider: null }] },
  });
  const missing = await authorize({}).catch((error: unknown) => error);
  expect(missing).toBeInstanceOf(OutboundProviderConfigurationError);
  expect(missing).toMatchObject({ code: "CREDENTIALS_MISSING", provider: "cloudflare-email" });

  // With the Workers EMAIL binding present, cloudflare-email needs no SMTP secret.
  (globalThis as { __PAPERBOY_ENV__?: unknown }).__PAPERBOY_ENV__ = {
    EMAIL: { send: async () => ({ messageId: "x" }) },
  };
  expect((await authorize({})).provider).toBe("cloudflare-email");
  const withBinding = await getOutboundProviderSettings({ actorUserId: userId, environment: {}, orgId });
  expect(withBinding.providers.find((provider) => provider.id === "cloudflare-email")).toMatchObject({
    configured: true,
    credentialScope: "operator-default",
    state: "ready",
  });
  delete (globalThis as { __PAPERBOY_ENV__?: unknown }).__PAPERBOY_ENV__;

  const sesEnvironment = {
    [organizationAwsSesVariable(orgId, "ACCESS_KEY_ID")]: "TESTSESACCESSKEY02",
    [organizationAwsSesVariable(orgId, "REGION")]: "ap-southeast-2",
    [organizationAwsSesVariable(orgId, "SECRET_ACCESS_KEY")]: "fixture-secret-access-key",
  };
  await updateOutboundProviderSettings({
    actorUserId: userId,
    environment: sesEnvironment,
    orgId,
    payload: { default_provider: "aws-ses" },
  });
  const ses = await authorizeSendingDomain(
    { environment: "live", fromDomain: domainName, orgId, providerEnvironment: sesEnvironment },
    { providerSenderDomains: async () => [domainName] },
  );
  expect(ses.provider).toBe("aws-ses");

  // Overrides are all-or-nothing: a foreign domain rejects the whole update.
  const before = await getOutboundProviderSettings({ actorUserId: userId, environment: {}, orgId });
  await expect(updateOutboundProviderSettings({
    actorUserId: userId,
    orgId,
    payload: {
      default_provider: "smtp",
      domain_overrides: [
        { domain_id: domainId, provider: "smtp" },
        { domain_id: otherDomainId, provider: "smtp" },
      ],
    },
  })).rejects.toMatchObject({ code: "DOMAIN_NOT_FOUND" });
  const after = await getOutboundProviderSettings({ actorUserId: userId, environment: {}, orgId });
  expect(after.defaultProvider).toBe(before.defaultProvider);
  expect(after.domains[0].overrideProvider).toBe(before.domains[0].overrideProvider);
  const [foreign] = await local.db.select().from(domains).where(eq(domains.id, otherDomainId));
  expect(foreign.outboundProvider).toBeNull();

  // Members may read but not manage provider settings.
  await expect(updateOutboundProviderSettings({
    actorUserId: memberId,
    orgId,
    payload: { default_provider: "smtp" },
  })).rejects.toThrow();
  await expect(updateOutboundProviderSettings({
    actorUserId: crypto.randomUUID(),
    orgId,
    payload: { default_provider: "smtp" },
  })).rejects.toMatchObject({ code: "MEMBERSHIP_REQUIRED" });
});

test("connection tests wrap unexpected failures without leaking details", async () => {
  const { orgId, userId } = await seed();
  await expect(testOutboundProviderConnection({
    actorUserId: userId,
    orgId,
    payload: { provider: "smtp" },
    testConnection: async () => {
      throw new Error("smtp://user:secret@host refused");
    },
  })).rejects.toMatchObject({ code: "CONNECTION_FAILED", provider: "smtp" });
  const ok = await testOutboundProviderConnection({
    actorUserId: userId,
    now: new Date("2026-12-08T00:00:00.000Z"),
    orgId,
    payload: { provider: "cloudflare-email" },
    testConnection: async () => null,
  });
  expect(ok).toEqual({ details: null, provider: "cloudflare-email", testedAt: new Date("2026-12-08T00:00:00.000Z") });
});

test("cloudflare-email on the Workers binding authorizes onboarded sender domains without PaperBoy DKIM", async () => {
  const { authorizeSendingDomain } = await import("../src/lib/domains");
  const { readySenderDomains } = await import("../src/lib/provider-sender-identities");
  const { orgs } = await import("../src/db/schema");
  const { eq } = await import("drizzle-orm");
  const { orgId } = await seed();
  const { db } = await import("../src/db");
  await db.update(orgs).set({ outboundProvider: "cloudflare-email" }).where(eq(orgs.id, orgId));
  (globalThis as { __PAPERBOY_ENV__?: unknown }).__PAPERBOY_ENV__ = {
    EMAIL: { send: async () => ({ messageId: "x" }) },
  };
  try {
    const environment = { PAPERBOY_CLOUDFLARE_EMAIL_SENDER_DOMAINS: "onboarded.example.com, other.example.org" };
    // Onboarded in Cloudflare but never added to PaperBoy: allowed.
    const onboarded = await authorizeSendingDomain({
      environment: "live",
      fromDomain: "onboarded.example.com",
      orgId,
      providerEnvironment: environment,
    });
    expect(onboarded).toMatchObject({ mode: "live", provider: "cloudflare-email" });
    // Neither onboarded nor PaperBoy-verified: rejected.
    await expect(
      authorizeSendingDomain({ environment: "live", fromDomain: "nope.example.net", orgId, providerEnvironment: environment }),
    ).rejects.toMatchObject({ code: "DOMAIN_NOT_VERIFIED" });
    const ready = await readySenderDomains({
      defaultProvider: "cloudflare-email",
      domains: [],
      environment,
      orgId,
      providerDomains: [],
    });
    expect(ready).toEqual(["onboarded.example.com", "other.example.org"]);
  } finally {
    delete (globalThis as { __PAPERBOY_ENV__?: unknown }).__PAPERBOY_ENV__;
  }
});

test("updating >100 domain provider overrides works on D1 and explicit undefined env keys fall back", async () => {
  const { orgId, userId } = await seed();
  const bulkDomains: Array<{ id: string; name: string; orgId: string }> = [];
  for (let i = 0; i < 105; i += 1) {
    bulkDomains.push({
      id: crypto.randomUUID(),
      name: `bulk-${i}.example.com`,
      orgId,
    });
  }
  for (let i = 0; i < bulkDomains.length; i += 5) {
    await local.db.insert(domains).values(bulkDomains.slice(i, i + 5));
  }

  const updated = await updateOutboundProviderSettings({
    actorUserId: userId,
    orgId,
    payload: {
      domain_overrides: bulkDomains.map((d) => ({
        domain_id: d.id,
        provider: "aws-ses",
      })),
    },
  });
  expect(
    updated.domains.filter((d) => d.overrideProvider === "aws-ses").length,
  ).toBe(105);

  const sesConfig = providerAwsSesConfiguration({
    environment: {
      AWS_ACCESS_KEY_ID: "TESTSESACCESSKEY99",
      AWS_REGION: "ap-southeast-2",
      AWS_SECRET_ACCESS_KEY: "fixture-secret-access-key",
      AWS_SES_REGION: undefined,
    },
    orgId,
  });
  expect(sesConfig?.region).toBe("ap-southeast-2");
});

test("outbound provider mutations enforce membership and role before payload validation", async () => {
  const { memberId, orgId } = await seed();
  await expect(
    updateOutboundProviderSettings({
      actorUserId: memberId,
      orgId,
      payload: {},
    }),
  ).rejects.toBeInstanceOf(AuthorizationError);
  await expect(
    updateOutboundProviderSettings({
      actorUserId: crypto.randomUUID(),
      orgId,
      payload: {},
    }),
  ).rejects.toMatchObject({ code: "MEMBERSHIP_REQUIRED" });
  await expect(
    testOutboundProviderConnection({
      actorUserId: memberId,
      orgId,
      payload: {},
      testConnection: async () => null,
    }),
  ).rejects.toBeInstanceOf(AuthorizationError);
  await expect(
    testOutboundProviderConnection({
      actorUserId: crypto.randomUUID(),
      orgId,
      payload: {},
      testConnection: async () => null,
    }),
  ).rejects.toMatchObject({ code: "MEMBERSHIP_REQUIRED" });
});

test("updateOutboundProviderSettings commits membership, overrides, org default, and domain read in one D1 batch", async () => {
  const { domainId, orgId, userId } = await seed();
  let batchCalls = 0;
  let standaloneStatements = 0;
  let insideBatch = false;
  const originalBatch = local.db.batch.bind(local.db);
  const originalQuery = local.sqlite.query.bind(local.sqlite);
  (local.db as unknown as { batch: typeof local.db.batch }).batch = (async (
    statements: Parameters<typeof local.db.batch>[0],
  ) => {
    batchCalls += 1;
    insideBatch = true;
    try {
      return await originalBatch(statements);
    } finally {
      insideBatch = false;
    }
  }) as unknown as typeof local.db.batch;
  local.sqlite.query = ((...args: Parameters<typeof local.sqlite.query>) => {
    if (!insideBatch) standaloneStatements += 1;
    return originalQuery(...args);
  }) as typeof local.sqlite.query;
  try {
    const updated = await updateOutboundProviderSettings({
      actorUserId: userId,
      orgId,
      payload: {
        default_provider: "aws-ses",
        domain_overrides: [{ domain_id: domainId, provider: "cloudflare-email" }],
      },
    });
    expect(updated.defaultProvider).toBe("aws-ses");
    expect(updated.domains[0]?.overrideProvider).toBe("cloudflare-email");
    expect(batchCalls).toBe(1);
    expect(standaloneStatements).toBe(0);
  } finally {
    (local.db as unknown as { batch: typeof local.db.batch }).batch = originalBatch;
    local.sqlite.query = originalQuery;
  }
});
