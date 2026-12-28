import "./support/d1-test-env";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import type { LocalDatabase } from "../src/db/local";
import { domains, orgInvites } from "../src/db/schema";
import { dkimDnsValue } from "../src/lib/dkim-core";
import { authorizeSendingDomain, configuredSpfRecord, createDomain, listDomains, verifyDomain } from "../src/lib/domains";
import { findLiveOrgForInboundRecipients } from "../src/lib/inbound";
import { updateOutboundProviderSettings } from "../src/lib/outbound-providers";
import { readySenderDomains } from "../src/lib/provider-sender-identities";
import { installD1TestDatabase } from "./d1-test-helpers";
import { seedMember, seedOrg, withLiveSmtpProvider } from "./helpers/d1-seed";

const { inviteOrganizationMember, listOrganizationInvitations } = await import("../src/lib/organizations");

const NAME = "mail.example.com";
const environment = {
  PAPERBOY_CLOUDFLARE_EMAIL_SENDER_DOMAINS: undefined as string | undefined,
  PAPERBOY_DKIM_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64"),
};
const original = Object.keys(environment).map((name) => [name, process.env[name]] as const);
const worker = globalThis as { __PAPERBOY_ENV__?: unknown };
let local: LocalDatabase;
let restoreSmtp: () => void;
beforeEach(() => {
  delete process.env.PAPERBOY_CLOUDFLARE_EMAIL_SENDER_DOMAINS;
  process.env.PAPERBOY_DKIM_ENCRYPTION_KEY = environment.PAPERBOY_DKIM_ENCRYPTION_KEY;
  local = installD1TestDatabase();
  restoreSmtp = withLiveSmtpProvider();
});
afterEach(() => {
  restoreSmtp();
  local.close();
  delete worker.__PAPERBOY_ENV__;
  for (const [name, value] of original) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

const dnsError = (code: string) => Object.assign(new Error(code), { code });

/** An organisation that has added the domain, and the DNS records that prove it. */
async function organisation(orgName: string, name = NAME) {
  const orgId = await seedOrg(local.db, orgName);
  const actor = { actorUserId: await seedMember(local.db, [orgId], undefined, "owner"), orgId };
  const { dkimKeys, id: domainId, verificationToken } = await createDomain({ ...actor, name });
  const key = dkimKeys[0]!;
  const records = new Map([
    [`_paperboy.${name}`, `paperboy-verification=${verificationToken}`],
    [name, configuredSpfRecord()],
    [`${key.selector}._domainkey.${name}`, dkimDnsValue(key.publicKey)],
  ]);
  const check = (failing?: { code: string; of: (host: string) => boolean }) =>
    verifyDomain({
      ...actor,
      domainId,
      resolveTxt: async (host) => {
        if (failing?.of(host)) throw dnsError(failing.code);
        const found = records.get(host);
        if (!found) throw dnsError("ENOTFOUND");
        return [[found]];
      },
    });
  return { actor, check, domainId };
}

const sends = (orgId: string) =>
  authorizeSendingDomain({ environment: "live", fromDomain: NAME, orgId }).then(
    ({ mode }) => mode,
    (error: { code: string }) => error.code,
  );
const receiver = (...to: string[]) => findLiveOrgForInboundRecipients(to);

test("a check during a DNS outage takes nothing away", async () => {
  const { actor, check } = await organisation("Shop");
  // It gives nothing either: only an answer proves a domain.
  expect((await check({ code: "ESERVFAIL", of: () => true })).domain.status).toBe("pending");
  const { verifiedAt } = (await check()).domain;

  for (const of of [() => true, (host: string) => host === NAME, (host: string) => host.includes("_domainkey")]) {
    const { domain } = await check({ code: "ESERVFAIL", of });
    expect(domain.status).toBe("verified");
    expect(domain.verifiedAt).toEqual(verifiedAt);
    expect(Object.values(domain.dnsChecks!)).toContain("error");
    expect([await sends(actor.orgId), await receiver(`help@${NAME}`)]).toEqual(["live", actor.orgId]);
  }
  // An answer that a record is gone does count, whatever else could not be looked up.
  const { domain } = await check({ code: "ENOTFOUND", of: (host) => host.startsWith("_paperboy.") });
  expect([domain.status, domain.verifiedAt]).toEqual(["pending", null]);
  expect(await sends(actor.orgId)).toBe("DOMAIN_NOT_VERIFIED");
});

test("mail goes to whoever proved last that the domain is theirs", async () => {
  const before = await organisation("Before");
  await before.check();
  const now = await organisation("Now");
  await now.check();
  await local.db.update(domains).set({ verifiedAt: new Date(1_000) }).where(eq(domains.id, before.domainId));
  expect(await receiver(`help@${NAME}`)).toBe(now.actor.orgId);

  // One email to two domains of different owners still belongs to neither.
  const other = await organisation("Other", "other.example.com");
  await other.check();
  expect(await receiver(`help@${NAME}`, "help@other.example.com")).toBeNull();
  // Two that proved it at the same moment cannot be told apart.
  await local.db.update(domains).set({ verifiedAt: new Date(1_000) });
  expect(await receiver(`help@${NAME}`)).toBeNull();
});

test("a domain that goes through another provider is not offered as ready by this one", async () => {
  worker.__PAPERBOY_ENV__ = { EMAIL: { send: async () => ({ messageId: "x" }) } };
  process.env.PAPERBOY_CLOUDFLARE_EMAIL_SENDER_DOMAINS = `${NAME},second.example.com`;
  const { actor, domainId } = await organisation("Shop");
  const ready = async (payload: object) => {
    const settings = await updateOutboundProviderSettings({ ...actor, payload });
    return readySenderDomains({
      defaultProvider: settings.defaultProvider,
      domains: await listDomains(actor),
      orgId: actor.orgId,
      providerDomains: settings.domains,
    });
  };
  expect(await ready({ default_provider: "cloudflare-email" })).toEqual([NAME, "second.example.com"]);
  expect(await sends(actor.orgId)).toBe("live");
  expect(await ready({ domain_overrides: [{ domain_id: domainId, provider: "smtp" }] })).toEqual(["second.example.com"]);
  expect(await sends(actor.orgId)).toBe("DOMAIN_NOT_VERIFIED");
});

test("somebody invited again was invited today", async () => {
  const orgId = await seedOrg(local.db, "Shop");
  const actorUserId = await seedMember(local.db, [orgId], undefined, "owner");
  const invite = () => inviteOrganizationMember({ actorUserId, email: "new@example.net", orgId, role: "member" });
  await invite();
  await local.db.update(orgInvites).set({ createdAt: new Date(1_000) });
  await invite();
  const [listed] = await listOrganizationInvitations(orgId);
  expect(Date.now() - listed!.createdAt.getTime()).toBeLessThan(60_000);
});
