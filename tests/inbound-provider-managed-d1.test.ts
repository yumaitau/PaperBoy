import { afterEach, beforeEach, expect, test } from "bun:test";
import { installTestDatabase, type LocalDatabase } from "../src/db/local";
import { orgs } from "../src/db/schema";
import { findLiveOrgForInboundRecipients } from "../src/lib/inbound";

let local: LocalDatabase;
beforeEach(() => {
  local = installTestDatabase();
});
afterEach(() => {
  delete (globalThis as { __PAPERBOY_ENV__?: unknown }).__PAPERBOY_ENV__;
  delete process.env.PAPERBOY_CLOUDFLARE_EMAIL_SENDER_DOMAINS;
  local.close();
});

test("cloudflare-email org receives for an onboarded domain with no PaperBoy domain row", async () => {
  const [org] = await local.db
    .insert(orgs)
    .values({ name: "Acme", outboundProvider: "cloudflare-email" })
    .returning();
  (globalThis as { __PAPERBOY_ENV__?: unknown }).__PAPERBOY_ENV__ = {
    EMAIL: { send: async () => ({ messageId: "x" }) },
  };
  process.env.PAPERBOY_CLOUDFLARE_EMAIL_SENDER_DOMAINS = "inbound.example.com,news.example.com";
  expect(await findLiveOrgForInboundRecipients(["hi@inbound.example.com"])).toBe(org.id);
  expect(await findLiveOrgForInboundRecipients(["hi@unknown.example"])).toBeNull();
});

test("two provider-managed orgs make an unowned recipient domain ambiguous (rejected)", async () => {
  await local.db.insert(orgs).values([
    { name: "A", outboundProvider: "cloudflare-email" },
    { name: "B", outboundProvider: "cloudflare-email" },
  ]);
  (globalThis as { __PAPERBOY_ENV__?: unknown }).__PAPERBOY_ENV__ = {
    EMAIL: { send: async () => ({ messageId: "x" }) },
  };
  process.env.PAPERBOY_CLOUDFLARE_EMAIL_SENDER_DOMAINS = "inbound.example.com";
  // Same behaviour as SES: never guess which tenant owns the mail.
  expect(await findLiveOrgForInboundRecipients(["hi@inbound.example.com"])).toBeNull();
});
