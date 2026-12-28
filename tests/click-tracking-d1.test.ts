import { afterEach, beforeEach, expect, test } from "bun:test";
import { installTestDatabase, type LocalDatabase } from "../src/db/local";
import { orgMembers, users } from "../src/db/schema";
import {
  createClickTrackingSignature,
  verifyClickTrackingSignature,
} from "../src/lib/click-tracking-core";
import {
  getDomainClickTracking,
  updateDomainClickTracking,
} from "../src/lib/click-tracking";
import { OpenTrackingConfigurationError } from "../src/lib/open-tracking-core";
import {
  createUnsubscribeToken,
  createUnsubscribeUrl,
  parseUnsubscribeSigningKey,
  UnsubscribeConfigurationError,
  readUnsubscribeToken,
} from "../src/lib/unsubscribe-core";
import { seedMember, seedOrg, seedVerifiedDomain } from "./helpers/d1-seed";

let local: LocalDatabase;
const previousKey = process.env.PAPERBOY_OPEN_TRACKING_SIGNING_KEY;
const previousUrl = process.env.PAPERBOY_PUBLIC_URL;
const previousAuthUrl = process.env.BETTER_AUTH_URL;

beforeEach(() => {
  local = installTestDatabase();
});

afterEach(() => {
  if (previousKey === undefined) delete process.env.PAPERBOY_OPEN_TRACKING_SIGNING_KEY;
  else process.env.PAPERBOY_OPEN_TRACKING_SIGNING_KEY = previousKey;
  if (previousUrl === undefined) delete process.env.PAPERBOY_PUBLIC_URL;
  else process.env.PAPERBOY_PUBLIC_URL = previousUrl;
  if (previousAuthUrl === undefined) delete process.env.BETTER_AUTH_URL;
  else process.env.BETTER_AUTH_URL = previousAuthUrl;
  local.close();
});

test("enabling domain click tracking requires signing key and public URL configuration", async () => {
  const orgId = await seedOrg(local.db, "Click tracking");
  const actorUserId = await seedMember(local.db, [orgId], "owner");
  const domainId = await seedVerifiedDomain(local.db, orgId, "click.example.net");

  delete process.env.PAPERBOY_OPEN_TRACKING_SIGNING_KEY;
  delete process.env.PAPERBOY_PUBLIC_URL;
  delete process.env.BETTER_AUTH_URL;

  // Missing signing key fails closed instead of saving a setting that crashes sends.
  await expect(
    updateDomainClickTracking({
      actorUserId,
      domainId,
      orgId,
      payload: { enabled: true },
    }),
  ).rejects.toBeInstanceOf(OpenTrackingConfigurationError);

  // Disabling still succeeds without tracking secrets configured.
  const disabled = await updateDomainClickTracking({
    actorUserId,
    domainId,
    orgId,
    payload: { enabled: false },
  });
  expect(disabled.enabled).toBe(false);

  // Verification returns false instead of throwing when signing key is missing.
  const validSig = createClickTrackingSignature({
    key: Buffer.alloc(32, 3),
    messageId: crypto.randomUUID(),
    targetUrl: "https://example.com/a",
  });
  expect(
    verifyClickTrackingSignature({
      messageId: crypto.randomUUID(),
      signature: validSig,
      targetUrl: "https://example.com/a",
    }),
  ).toBe(false);

  // With valid signing key and HTTPS public URL, enabling persists cleanly.
  process.env.PAPERBOY_OPEN_TRACKING_SIGNING_KEY = Buffer.alloc(32, 5).toString("base64");
  process.env.PAPERBOY_PUBLIC_URL = "https://paperboy.example";
  const enabled = await updateDomainClickTracking({
    actorUserId,
    domainId,
    orgId,
    payload: { enabled: true, tracking_subdomain: "links.click.example.net" },
  });
  expect(enabled.enabled).toBe(true);
  expect(enabled.trackingSubdomain).toBe("links.click.example.net");

  const loaded = await getDomainClickTracking({ actorUserId, domainId, orgId });
  expect(loaded.enabled).toBe(true);
  expect(loaded.trackingSubdomain).toBe("links.click.example.net");

  // Single-batch atomic update and auth-before-validation precedence.
  const memberId = crypto.randomUUID();
  await local.db.insert(users).values({
    email: `${memberId}@example.com`,
    id: memberId,
    name: "Member",
    timezone: "Australia/Sydney",
  });
  await local.db.insert(orgMembers).values({
    orgId,
    role: "member",
    userId: memberId,
  });
  await expect(
    updateDomainClickTracking({
      actorUserId: memberId,
      domainId,
      orgId,
      payload: { enabled: "invalid" },
    }),
  ).rejects.toMatchObject({ code: "FORBIDDEN" });
  await expect(
    updateDomainClickTracking({
      actorUserId: memberId,
      domainId,
      orgId,
      payload: { enabled: false },
    }),
  ).rejects.toMatchObject({ code: "FORBIDDEN" });
  expect((await getDomainClickTracking({ actorUserId, domainId, orgId })).enabled).toBe(true);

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
    const toggled = await updateDomainClickTracking({
      actorUserId,
      domainId,
      orgId,
      payload: { enabled: false, tracking_subdomain: null },
    });
    expect(toggled.enabled).toBe(false);
    expect(batchCalls).toBe(1);
    expect(standaloneStatements).toBe(0);
  } finally {
    (local.db as unknown as { batch: typeof local.db.batch }).batch = originalBatch;
    local.sqlite.query = originalQuery;
  }
});

test("unsubscribe tokens reject trailing dots and extra segments", () => {
  const key = Buffer.alloc(32, 8);
  const contactId = crypto.randomUUID();
  const recipient = { contactId, email: "reader@example.net", orgId: crypto.randomUUID() };
  const token = createUnsubscribeToken({ ...recipient, key });
  expect(readUnsubscribeToken({ key, token })?.contactId).toBe(contactId);
  expect(readUnsubscribeToken({ key, token: `${token}.` })).toBeNull();
  expect(readUnsubscribeToken({ key, token: `${token}.extra` })).toBeNull();
  expect(() => parseUnsubscribeSigningKey("A".repeat(65))).toThrow(
    UnsubscribeConfigurationError,
  );
  for (const badUrl of [
    " https://paperboy.example",
    "https://paperboy.example\n",
    "https://paperboy.example\t/x",
  ]) {
    expect(() =>
      createUnsubscribeUrl({ baseUrl: badUrl, ...recipient, key }),
    ).toThrow(UnsubscribeConfigurationError);
  }
});
