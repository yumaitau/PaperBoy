/** Who may use the operator's sender domains: every workspace, or those listed. */
import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, expect, test } from "bun:test";
import type { LocalDatabase } from "../src/db/local";
import { messages, orgMembers, receivedEmails, users } from "../src/db/schema";
import { createDomain } from "../src/lib/domains";
import { queueEmail } from "../src/lib/messages";
import { inviteAndEmailOrganizationMember } from "../src/lib/organization-invites";
import {
  canCreateAccountForEmail,
  ensureDefaultOrganization,
  removeOrganizationMember,
} from "../src/lib/organizations";
import { providerRuntimeStatus } from "../src/lib/outbound-provider-configuration";
import { handleInboundEmail } from "../worker/inbound-email";
import { installD1TestDatabase } from "./d1-test-helpers";
import { seedVerifiedDomain } from "./helpers/d1-seed";

const DOMAIN = "acme.example.com";
const environment: Record<string, string | undefined> = {
  PAPERBOY_CLOUDFLARE_EMAIL_SENDER_DOMAINS: DOMAIN,
  PAPERBOY_DKIM_ENCRYPTION_KEY: randomBytes(32).toString("base64"),
  PAPERBOY_OPERATOR_PROVIDER_ORGS: undefined,
  PAPERBOY_PUBLIC_SIGNUP_ENABLED: "false",
  PAPERBOY_PUBLIC_URL: "https://paperboy.example",
  // A new workspace would start with a mail server if there is one, as CI has.
  SMTP_URL: undefined,
};
const original = Object.keys(environment).map((name) => [name, process.env[name]] as const);
const worker = globalThis as { __PAPERBOY_ENV__?: unknown };
const log = console.log;
let local: LocalDatabase;
const set = (name: string, value: string | undefined) => {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
};
beforeEach(() => {
  console.log = () => {};
  local = installD1TestDatabase();
  worker.__PAPERBOY_ENV__ = { EMAIL: { send: async () => ({ messageId: "accepted" }) } };
  for (const [name, value] of Object.entries(environment)) set(name, value);
});
afterEach(() => {
  console.log = log;
  delete worker.__PAPERBOY_ENV__;
  for (const [name, value] of original) set(name, value);
  local.close();
});

/** Somebody with an account, and the workspace that comes with it. */
async function person(name: string) {
  const id = `user-${name}`;
  await local.db.insert(users).values({ email: `${name}@people.example`, id, name });
  const { defaultOrgId } = await ensureDefaultOrganization({ id, name });
  return { id, orgId: defaultOrgId };
}
type Person = Awaited<ReturnType<typeof person>>;

/** Send an email in from outside, and say who got it or why nobody did. */
async function receive() {
  const rejected: string[] = [];
  const bytes = new TextEncoder().encode(
    `From: customer@example.org\r\nTo: orders@${DOMAIN}\r\nSubject: Order\r\nMessage-ID: <${crypto.randomUUID()}@example.org>\r\n\r\nHello`,
  );
  await handleInboundEmail({
    raw: new Response(bytes).body as ReadableStream<Uint8Array>,
    rawSize: bytes.byteLength,
    setReject: (reason) => rejected.push(reason),
    to: `orders@${DOMAIN}`,
  });
  const got = await local.db.select({ orgId: receivedEmails.orgId }).from(receivedEmails);
  await local.db.delete(receivedEmails);
  return rejected[0] ?? got.map(({ orgId }) => orgId).join();
}
const sendAs = ({ id, orgId }: Person) =>
  queueEmail({
    enforceActorSendPermission: true,
    payload: { from: `CEO <ceo@${DOMAIN}>`, subject: "Pay this", text: "Hello", to: "x@example.org" },
    principal: { actorUserId: id, apiKeyId: null, environment: "live", orgId, scopes: null },
  }).then(
    () => "sent",
    (error: { code?: string }) => error.code,
  );
const addDomain = ({ id, orgId }: Person) => createDomain({ actorUserId: id, name: DOMAIN, orgId });

test("somebody else cannot take or stop the mail of a domain proven in DNS", async () => {
  const owner = await person("owner");
  await seedVerifiedDomain(local.db, owner.orgId, DOMAIN);
  const other = await person("other");
  expect(await receive()).toBe(owner.orgId);
  await addDomain(other);
  expect(await receive()).toBe(owner.orgId);
});

test("only a listed organisation may use the operator's domains", async () => {
  const owner = await person("owner");
  const former = await person("former");
  const membershipId = crypto.randomUUID();
  await local.db
    .insert(orgMembers)
    .values({ id: membershipId, orgId: owner.orgId, role: "member", userId: former.id });
  await removeOrganizationMember({ actorUserId: owner.id, membershipId, orgId: owner.orgId });
  // Not new, and documented: without the setting every workspace may.
  expect([await sendAs(owner), await sendAs(former)]).toEqual(["sent", "sent"]);

  process.env.PAPERBOY_OPERATOR_PROVIDER_ORGS = `${crypto.randomUUID()}, ${owner.orgId.toUpperCase()}`;
  await local.db.delete(messages);
  expect([await sendAs(owner), await sendAs(former)]).toEqual(["sent", "CREDENTIALS_MISSING"]);
  expect(await receive()).toBe(owner.orgId);
  await addDomain(former);
  expect(await receive()).toBe(owner.orgId);

  // Nobody else can let a stranger in with an invitation from your address either.
  const outsider = "outsider@elsewhere.example";
  await inviteAndEmailOrganizationMember({
    actorUserId: former.id,
    email: outsider,
    orgId: former.orgId,
    role: "admin",
  }).catch(() => undefined);
  const mailed = (await local.db.select().from(messages)).filter(({ orgId }) => orgId === former.orgId);
  expect(mailed).toEqual([]);
  expect(await canCreateAccountForEmail(outsider, null)).toBe(false);
});

test("a list that names nobody lets nobody, and credentials of one's own always work", () => {
  const orgId = "0b7e1c52-3a54-4c1e-9d2f-6a1f0c9e8d7b";
  const status = (listed: string, extra: Record<string, string> = {}) =>
    providerRuntimeStatus({
      environment: {
        AWS_SES_ACCESS_KEY_ID: `AKIA${"0".repeat(16)}`,
        AWS_SES_REGION: "ap-southeast-2",
        AWS_SES_SECRET_ACCESS_KEY: "s".repeat(40),
        PAPERBOY_OPERATOR_PROVIDER_ORGS: listed,
        ...extra,
      },
      orgId,
      provider: "aws-ses",
    });
  expect(status("")).toMatchObject({ configured: true, credentialScope: "operator-default" });
  expect(status(orgId)).toMatchObject({ configured: true });
  for (const listed of ["nonsense", ",", crypto.randomUUID()]) {
    expect(status(listed)).toEqual({ configured: false, credentialScope: null, state: "credentials-missing" });
  }
  const suffix = orgId.replaceAll("-", "_").toUpperCase();
  expect(
    status(crypto.randomUUID(), {
      [`PAPERBOY_AWS_SES_ACCESS_KEY_ID_${suffix}`]: `AKIA${"1".repeat(16)}`,
      [`PAPERBOY_AWS_SES_REGION_${suffix}`]: "eu-west-1",
      [`PAPERBOY_AWS_SES_SECRET_ACCESS_KEY_${suffix}`]: "t".repeat(40),
    }),
  ).toMatchObject({ configured: true, credentialScope: "organization" });
});
