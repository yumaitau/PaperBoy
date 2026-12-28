import assert from "node:assert/strict";
import test from "node:test";
import {
  providerVerifiedSenderDomains,
  readySenderDomains,
} from "../src/lib/provider-sender-identities.ts";

const orgId = "11111111-1111-4111-8111-111111111111";

test("SES sender identities come from sending-enabled verified provider domains", async () => {
  const domains = await providerVerifiedSenderDomains({
    orgId,
    provider: "aws-ses",
    async testConnection() {
      return {
        accountMode: "production",
        region: "ap-southeast-2",
        sendingEnabled: true,
        verifiedDomains: ["NEWS.EXAMPLE.COM", "mail.example.com", "news.example.com", "invalid"],
      };
    },
  });

  assert.deepEqual(domains, ["mail.example.com", "news.example.com"]);
});

test("disabled provider account exposes no sender identities", async () => {
  const domains = await providerVerifiedSenderDomains({
    orgId,
    provider: "aws-ses",
    async testConnection() {
      return {
        accountMode: "sandbox",
        region: "ap-southeast-2",
        sendingEnabled: false,
        verifiedDomains: ["news.example.com"],
      };
    },
  });

  assert.deepEqual(domains, []);
});

test("SES provider identities are ready without PaperBoy DNS records", async () => {
  const domains = await readySenderDomains({
    defaultProvider: "aws-ses",
    domains: [],
    orgId,
    providerDomains: [],
    async testConnection() {
      return {
        accountMode: "production",
        region: "ap-southeast-2",
        sendingEnabled: true,
        verifiedDomains: ["mail.example.com", "news.example.com"],
      };
    },
  });

  assert.deepEqual(domains, ["mail.example.com", "news.example.com"]);
});

test("SES overrides expose only matching local identities", async () => {
  const domains = await readySenderDomains({
    defaultProvider: "smtp",
    domains: [
      {
        dkimKeys: [{ status: "active" }],
        id: "ses-domain",
        name: "news.example.com",
        status: "verified",
      },
    ],
    orgId,
    providerDomains: [
      { effectiveProvider: "aws-ses", id: "ses-domain" },
    ],
    async testConnection() {
      return {
        accountMode: "production",
        region: "ap-southeast-2",
        sendingEnabled: true,
        verifiedDomains: ["mail.example.com", "news.example.com"],
      };
    },
  });

  assert.deepEqual(domains, ["news.example.com"]);
});

test("failing override provider does not hide healthy domains from other providers", async () => {
  const domains = await readySenderDomains({
    defaultProvider: "smtp",
    domains: [
      {
        dkimKeys: [{ status: "active" }],
        id: "smtp-domain",
        name: "healthy.example.com",
        status: "verified",
      },
      {
        dkimKeys: [{ status: "active" }],
        id: "broken-ses-domain",
        name: "broken-ses.example.com",
        status: "verified",
      },
    ],
    orgId,
    providerDomains: [
      { effectiveProvider: "smtp", id: "smtp-domain" },
      { effectiveProvider: "aws-ses", id: "broken-ses-domain" },
    ],
    async testConnection() {
      throw new Error("SES temporarily unreachable");
    },
  });

  assert.deepEqual(domains, ["healthy.example.com"]);
});

test("a domain that its own provider has verified is ready without PaperBoy DNS records", async () => {
  const domain = (id, name) => ({ dkimKeys: [], id, name, status: "pending" });
  const ready = await readySenderDomains({
    defaultProvider: "smtp",
    domains: [domain("a", "news.example.com"), domain("b", "other.example.com"), domain("c", "mail.example.com")],
    orgId,
    providerDomains: [
      { effectiveProvider: "aws-ses", id: "a" },
      { effectiveProvider: "aws-ses", id: "b" },
      { effectiveProvider: "smtp", id: "c" },
    ],
    async testConnection() {
      return {
        accountMode: "production",
        region: "ap-southeast-2",
        sendingEnabled: true,
        verifiedDomains: ["mail.example.com", "news.example.com"],
      };
    },
  });
  assert.deepEqual(ready, ["news.example.com"]);
});
