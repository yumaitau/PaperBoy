import { afterEach, beforeEach, expect, test } from "bun:test";
import { installTestDatabase, type LocalDatabase } from "../src/db/local";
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
  verifyUnsubscribeToken,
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
});

test("unsubscribe tokens reject trailing dots and extra segments", () => {
  const key = Buffer.alloc(32, 8);
  const contactId = crypto.randomUUID();
  const token = createUnsubscribeToken({ contactId, key });
  expect(verifyUnsubscribeToken({ key, token })).toBe(contactId);
  expect(verifyUnsubscribeToken({ key, token: `${token}.` })).toBeNull();
  expect(verifyUnsubscribeToken({ key, token: `${token}.extra` })).toBeNull();
});
