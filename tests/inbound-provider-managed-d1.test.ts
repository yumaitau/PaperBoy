import { afterEach, beforeEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { installTestDatabase, type LocalDatabase } from "../src/db/local";
import { domains, orgs } from "../src/db/schema";
import { findLiveOrgForInboundRecipients, receiveInboundEmail } from "../src/lib/inbound";
import { seedVerifiedDomain } from "./helpers/d1-seed";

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

test("a verified domain keeps receiving while its sending provider is not usable", async () => {
  // Neither provider has credentials here, as when they are being replaced.
  for (const outboundProvider of ["smtp", "aws-ses", "cloudflare-email"] as const) {
    const [org] = await local.db
      .insert(orgs)
      .values({ name: outboundProvider, outboundProvider })
      .returning();
    const name = `${outboundProvider}.example.org`;
    const domainId = await seedVerifiedDomain(local.db, org.id, name);
    const to = `orders+1@${name}`;
    expect(await findLiveOrgForInboundRecipients([to])).toBe(org.id);
    const received = await receiveInboundEmail({
      envelopeRecipients: [to],
      payload: { from: "customer@example.net", subject: outboundProvider, text: "Hi", to: [to] },
      principal: { environment: "live", orgId: org.id },
    });
    expect(received).toMatchObject({ environment: "live", to: [to] });

    // Ownership is still required.
    await local.db.update(domains).set({ status: "pending" }).where(eq(domains.id, domainId));
    expect(await findLiveOrgForInboundRecipients([to])).toBeNull();
  }
});
