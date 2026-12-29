import { answer, form, signInAs, signUp, type ConsoleUser } from "./support/console";
import { afterAll, beforeAll, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { eq } from "drizzle-orm";
import type { LocalDatabase } from "../src/db/local";
import {
  broadcasts,
  domainDkimKeys,
  domains,
  messages,
  orgInvites,
  orgMembers,
  orgs,
  receivedEmails,
  users,
  webhookDeliveries,
} from "../src/db/schema";
import { createApiKey, revokeApiKey } from "../src/lib/api-keys";
import { createAudience, createContact } from "../src/lib/audiences";
import { createBroadcast } from "../src/lib/broadcasts";
import { setJobQueueProducer } from "../src/lib/job-queue";
import { createSegment } from "../src/lib/segments";
import { createSuppression } from "../src/lib/suppressions";
import { createTemplate, publishTemplate } from "../src/lib/templates";
import { createUnsubscribeToken } from "../src/lib/unsubscribe-core";
import { createWebhook } from "../src/lib/webhooks";
import { installD1TestDatabase } from "./d1-test-helpers";

/**
 * Anyone can post to a server action, whatever the console shows them, so each
 * has to check the session, the role, and the organisation by itself. Every one
 * runs here on the real session code, as the owner, a member, somebody else's
 * owner, and nobody. The table below must name every action that exists.
 */
setDefaultTimeout(60_000);
const APP = new URL("../src/app/", import.meta.url);
/** In every record of the first organisation, and nowhere else. */
const MARK = "Harbour Press";

type Field = string | File;
type Action = {
  /** Arguments before the form, for actions that take any. */
  before?: unknown[];
  fields?: Record<string, Field>;
  /** Members and signed-out people may do these. */
  open?: "anyone" | "members";
  /** Takes arguments, but no form. */
  plain?: true;
  /** What the owner's answer looks like when it worked. */
  works: RegExp;
};

const previousEnvironment = { ...process.env };
const realFetch = globalThis.fetch;
let local: LocalDatabase;
let owner: ConsoleUser;
let member: ConsoleUser;
let stranger: ConsoleUser;
let actions: Record<string, Action>;
let logged: ReturnType<typeof spyOn>;

const csv = (text: string) => new File([text], "list.csv", { type: "text/csv" });

beforeAll(async () => {
  const key = () => randomBytes(32).toString("base64");
  Object.assign(process.env, {
    PAPERBOY_CLOUDFLARE_EMAIL_SENDER_DOMAINS: "sender.example.com,second.example.com",
    PAPERBOY_DKIM_ENCRYPTION_KEY: key(),
    PAPERBOY_OPEN_TRACKING_SIGNING_KEY: key(),
    PAPERBOY_PUBLIC_URL: "https://paperboy.test",
    PAPERBOY_UNSUBSCRIBE_SIGNING_KEY: key(),
    PAPERBOY_WEBHOOK_ENCRYPTION_KEY: key(),
  });
  (globalThis as { __PAPERBOY_ENV__?: unknown }).__PAPERBOY_ENV__ = {
    EMAIL: { send: async () => ({ messageId: "<sent@cf.example>" }) },
  };
  globalThis.fetch = (async () => Response.json({ Answer: [], Status: 3 })) as unknown as typeof fetch;
  setJobQueueProducer({ send: async () => undefined });
  logged = spyOn(console, "error").mockImplementation(() => undefined);

  local = installD1TestDatabase();
  const { db } = local;
  owner = await signUp("Owner");
  member = await signUp("Member");
  stranger = await signUp("Stranger");
  await db.update(orgs).set({ outboundProvider: "cloudflare-email" });
  await db.update(orgs).set({ name: MARK }).where(eq(orgs.id, owner.orgId));
  await db.insert(orgMembers).values({ orgId: owner.orgId, role: "member", userId: member.id });
  await db.update(users).set({ activeOrgId: owner.orgId }).where(eq(users.id, member.id));
  await db.update(users).set({ emailVerified: true });

  const { orgId } = owner;
  const actor = { actorUserId: owner.id, orgId };
  const [membership] = await db.select().from(orgMembers).where(eq(orgMembers.userId, member.id)).orderBy(orgMembers.createdAt);
  const memberships = await db.select().from(orgMembers).where(eq(orgMembers.orgId, orgId));
  const membershipId = memberships.find(({ userId }) => userId === member.id)?.id ?? membership!.id;
  const audience = await createAudience({ ...actor, payload: { name: `${MARK} readers` } });
  const contact = await createContact({
    ...actor,
    audienceId: audience.id,
    payload: { email: "reader@example.net", name: `${MARK} reader` },
  });
  const segment = await createSegment({ ...actor, payload: { name: `${MARK} segment` } });
  const template = await createTemplate({
    ...actor,
    payload: { name: `${MARK} news`, subject: `${MARK} subject`, text: `${MARK} text` },
  });
  await publishTemplate({ ...actor, templateId: template.id });
  const suppression = await createSuppression({
    ...actor,
    payload: { email: "blocked@example.net", reason: "manual" },
  });
  const apiKey = await createApiKey({ ...actor, environment: "live", name: `${MARK} key` });
  const revokedKey = await createApiKey({ ...actor, environment: "live", name: `${MARK} old key` });
  await revokeApiKey({ ...actor, apiKeyId: revokedKey.id });
  const broadcastAt = async (scheduledFor: string) =>
    (
      await createBroadcast(
        {
          payload: {
            audience_id: audience.id,
            from: `${MARK} <news@sender.example.com>`,
            name: `${MARK} edition`,
            scheduled_for: scheduledFor,
            template_id: template.id,
          },
          principal: { ...actor, apiKeyId: null, environment: "live", scopes: null },
        },
        { unsubscribeUrl: () => "https://paperboy.test/unsubscribe?token=t" },
      )
    ).id;
  const broadcast = await broadcastAt("2090-01-01T00:00:00.000Z");
  const paused = await broadcastAt("2090-02-01T00:00:00.000Z");
  local.sqlite.query("update broadcasts set status = 'paused', paused_at = 1 where id = ?").run(paused);
  const running = await broadcastAt("2090-03-01T00:00:00.000Z");
  local.sqlite.query("update broadcasts set status = 'running' where id = ?").run(running);
  const orphaned = await broadcastAt("2090-04-01T00:00:00.000Z");
  local.sqlite.query("update broadcasts set created_by_user_id = null where id = ?").run(orphaned);
  const ended = await broadcastAt("2090-05-01T00:00:00.000Z");
  local.sqlite.query("update broadcasts set status = 'completed', environment = 'test' where id = ?").run(ended);

  const [first, second, bare] = await db
    .insert(domains)
    .values(
      ["sender", "second", "bare"].map((name) => ({
        name: `${name}.example.com`,
        orgId,
        status: "verified" as const,
        verifiedAt: new Date(),
      })),
    )
    .returning();
  await db.insert(domainDkimKeys).values(
    [
      { domainId: first!.id, selector: "one", status: "active" as const },
      { domainId: second!.id, selector: "two", status: "active" as const },
      { domainId: second!.id, selector: "old", status: "retiring" as const },
    ].map((row) => ({
      ...row,
      activatedAt: new Date(),
      dnsStatus: "matched",
      encryptedPrivateKey: "test-only",
      publicKey: "test-only",
    })),
  );
  const [failed] = await db
    .insert(messages)
    .values({
      attemptCount: 5,
      deliveryMode: "live",
      environment: "live",
      failedAt: new Date(),
      failureReason: `${MARK} server was down.`,
      from: "news@sender.example.com",
      orgId,
      outboundProvider: "cloudflare-email",
      status: "failed",
      subject: `${MARK} order`,
      textBody: `${MARK} body`,
      to: ["reader@example.net"],
    })
    .returning();
  const { endpoint } = await createWebhook({
    ...actor,
    payload: { url: "https://hooks.example.com/harbour" },
  });
  const [received] = await db
    .insert(receivedEmails)
    .values({
      contentSha256: "a".repeat(64),
      environment: "live",
      from: "ann@example.net",
      orgId,
      subject: `${MARK} reply`,
      textBody: "Hello",
      to: ["help@sender.example.com"],
    })
    .returning();
  const [delivery] = await db
    .insert(webhookDeliveries)
    .values({
      attemptCount: 5,
      body: "{}",
      encryptedSecret: "x".repeat(64),
      endpointId: endpoint.id,
      failedAt: new Date(),
      failureReason: `${MARK} receiver was down.`,
      orgId,
      receivedEmailId: received!.id,
      status: "failed",
      url: endpoint.url,
    })
    .returning();
  const invite = async (email: string, invitedTo: string) =>
    (
      await db
        .insert(orgInvites)
        .values({ email: email.toLowerCase(), orgId: invitedTo, role: "member" })
        .returning()
    )[0]!.id;
  const pending = await invite("newcomer@example.net", orgId);
  // Only the owner can accept this one, into the stranger's organisation.
  const forOwner = await invite(owner.email, stranger.orgId);

  const broadcastEdit = {
    from: "news@sender.example.com",
    html: "<p>Hello</p>",
    scheduleText: "1 March 2090 at 9 am",
    subject: "Hello",
  };
  const templateFields = { html: "<p>Hi</p>", name: "Edition", subject: "Hi", text: "Hi" };
  const domainId = first!.id;
  actions = {
    "(auth)/invite/[invitationId]/actions.ts acceptInvitationFromLinkAction": {
      fields: { invitationToken: forOwner },
      open: "members",
      works: /saved=accepted/,
    },
    "(auth)/invite/[invitationId]/actions.ts switchInvitationAccountAction": {
      fields: { invitationToken: pending },
      open: "anyone",
      works: /^\/invite\//,
    },
    "app/actions.ts signOutAction": { open: "members", works: /^\/sign-in$/ },
    "app/api-keys/actions.ts cancelKeyEmailsAction": {
      fields: { apiKeyId: revokedKey.id },
      works: /saved=emails-cancelled/,
    },
    "app/api-keys/actions.ts createApiKeyAction": {
      before: [{ display: null, error: null, rawKey: null }],
      fields: { environment: "live", name: "Deploys", ttl: "never" },
      works: /"error":null/,
    },
    "app/api-keys/actions.ts deleteApiKeyAction": {
      fields: { apiKeyId: apiKey.id },
      works: /Revoke%20this%20API%20key/,
    },
    "app/api-keys/actions.ts revokeApiKeyAction": {
      fields: { apiKeyId: apiKey.id },
      works: /saved=revoked/,
    },
    "app/audiences/actions.ts createAudienceAction": {
      fields: { name: "Subscribers" },
      works: /saved=audience-created/,
    },
    "app/audiences/actions.ts createContactAction": {
      fields: { audienceId: audience.id, email: "new@example.net", name: "New" },
      works: /saved=contact-created/,
    },
    "app/audiences/actions.ts createSegmentAction": {
      fields: { name: "Locals" },
      works: /saved=segment-created/,
    },
    "app/audiences/actions.ts deleteAudienceAction": {
      fields: { audienceId: audience.id, confirm: "yes" },
      works: /saved=audience-deleted/,
    },
    "app/audiences/actions.ts deleteContactAction": {
      fields: { audienceId: audience.id, confirm: "yes", contactId: contact.id },
      works: /saved=contact-deleted/,
    },
    "app/audiences/actions.ts deleteSegmentAction": {
      fields: { confirm: "yes", segmentId: segment.id },
      works: /saved=segment-deleted/,
    },
    "app/audiences/actions.ts deleteUnsubscribedContactsAction": {
      fields: { audienceId: audience.id, confirm: "yes" },
      works: /saved=unsubscribed-deleted/,
    },
    "app/audiences/actions.ts importContactsAction": {
      fields: { audienceId: audience.id, csv: csv("email,name\nimported@example.net,I\n") },
      works: /saved=contacts-imported/,
    },
    "app/audiences/actions.ts resubscribeContactAction": {
      fields: { audienceId: audience.id, confirm: "yes", contactId: contact.id },
      works: /saved=contact-resubscribed/,
    },
    "app/audiences/actions.ts updateAudienceAction": {
      fields: { audienceId: audience.id, name: "Renamed" },
      works: /saved=audience-updated/,
    },
    "app/audiences/actions.ts updateContactAction": {
      fields: {
        audienceId: audience.id,
        contactId: contact.id,
        email: "reader@example.net",
        name: "Renamed",
      },
      works: /saved=contact-updated/,
    },
    "app/broadcasts/actions.ts cancelBroadcastAction": {
      fields: { broadcastId: broadcast },
      works: /success=cancel/,
    },
    "app/broadcasts/actions.ts createBroadcastAction": {
      fields: {
        attempt: crypto.randomUUID(),
        audienceId: audience.id,
        consentConfirmed: "yes",
        delivery: "scheduled",
        from: "news@sender.example.com",
        name: "Edition",
        scheduledLocal: "2090-03-01T09:00",
        templateId: template.id,
      },
      works: /success=scheduled/,
    },
    "app/broadcasts/actions.ts deleteBroadcastAction": {
      fields: { broadcastId: broadcast, confirm: "yes" },
      works: /success=delete/,
    },
    "app/broadcasts/actions.ts pauseBroadcastAction": {
      fields: { broadcastId: running },
      works: /success=pause/,
    },
    "app/broadcasts/actions.ts refreshBroadcastAudienceAction": {
      fields: { audienceId: audience.id, broadcastId: broadcast },
      works: /success=audience/,
    },
    "app/broadcasts/actions.ts resumeBroadcastAction": {
      fields: { broadcastId: paused },
      works: /success=resume/,
    },
    "app/broadcasts/actions.ts sendBroadcastTestEmailAction": {
      before: [{ error: null, queuedId: null }],
      fields: { ...broadcastEdit, broadcastId: broadcast, text: "", to: "me@example.net" },
      works: /"error":null/,
    },
    "app/broadcasts/actions.ts resendBroadcastEmailsAction": {
      fields: { broadcastId: ended },
      works: /success=none-to-send-again/,
    },
    "app/broadcasts/actions.ts takeOverBroadcastAction": {
      fields: { broadcastId: orphaned },
      works: /success=taken-over/,
    },
    "app/broadcasts/actions.ts updateBroadcastAction": {
      fields: { ...broadcastEdit, audienceId: audience.id, broadcastId: broadcast },
      works: /success=updated/,
    },
    "app/domains/actions.ts createDomainAction": {
      fields: { name: "third.example.com" },
      works: /saved=created/,
    },
    "app/domains/actions.ts deleteDomainAction": { fields: { domainId }, works: /saved=deleted/ },
    "app/domains/actions.ts finalizeDkimRotationAction": {
      fields: { domainId: second!.id },
      works: /saved=rotation-finalised/,
    },
    "app/domains/actions.ts rotateDkimAction": {
      fields: { domainId },
      works: /saved=rotation-started/,
    },
    "app/domains/actions.ts setupDkimAction": {
      fields: { domainId: bare!.id },
      works: /saved=dkim-ready/,
    },
    "app/domains/actions.ts updateDomainClickTrackingAction": {
      fields: { domainId, enabled: "on", trackingSubdomain: "" },
      works: /saved=click-tracking/,
    },
    "app/domains/actions.ts verifyDomainAction": { fields: { domainId }, works: /saved=checked/ },
    "app/logs/actions.ts getMessageDrawerAction": {
      before: [failed!.id],
      open: "members",
      plain: true,
      works: /"ok":true/,
    },
    "app/logs/actions.ts retryMessageAction": {
      before: [failed!.id],
      plain: true,
      works: /"status":"queued"/,
    },
    "app/logs/actions.ts sendQueuedMessagesAction": { plain: true, works: /dispatched=0/ },
    "app/organization/actions.ts acceptInvitationAction": {
      fields: { invitationId: forOwner },
      open: "members",
      works: /saved=accepted/,
    },
    "app/organization/actions.ts inviteMemberAction": {
      fields: { email: "colleague@example.net", role: "member" },
      works: /saved=invitation/,
    },
    "app/organization/actions.ts changeMemberRoleAction": {
      fields: { membershipId, role: "admin" },
      works: /saved=role/,
    },
    "app/organization/actions.ts leaveOrganizationAction": {
      fields: { orgId },
      open: "members",
      // The owner has to stay; console-roles-d1.test.ts has those who may go.
      works: /error=owner_cannot_leave/,
    },
    "app/organization/actions.ts removeMemberAction": {
      fields: { membershipId },
      works: /saved=removed/,
    },
    "app/organization/actions.ts renameOrganizationAction": {
      fields: { name: "Renamed" },
      works: /saved=renamed/,
    },
    "app/organization/actions.ts revokeInvitationAction": {
      fields: { invitationId: pending },
      works: /saved=invitation-withdrawn/,
    },
    "app/organization/actions.ts switchOrganizationAction": {
      fields: { orgId },
      open: "members",
      works: /^\/app\/organization$/,
    },
    "app/organization/actions.ts testOutboundProviderAction": {
      fields: { provider: "cloudflare-email" },
      works: /saved=provider-tested/,
    },
    "app/organization/actions.ts updateDefaultOutboundProviderAction": {
      fields: { provider: "cloudflare-email" },
      works: /saved=outbound-provider/,
    },
    "app/organization/actions.ts updateDomainOutboundProviderAction": {
      fields: { domainId, provider: "cloudflare-email" },
      works: /saved=domain-provider/,
    },
    "app/organization/actions.ts updateOpenTrackingAction": {
      fields: { enabled: "on" },
      works: /saved=open-tracking/,
    },
    "app/organization/actions.ts updateRateLimitsAction": {
      fields: { liveLimitPerMinute: "7", testLimitPerMinute: "9" },
      works: /saved=rate-limits/,
    },
    "app/send/actions.ts sendTestEmailAction": {
      fields: {
        fromDomain: "sender.example.com",
        html: "",
        subject: "Hi",
        text: "Hi",
        to: "me@example.net",
      },
      works: /queued=/,
    },
    "app/settings/actions.ts updateTimeZoneAction": {
      fields: { timezone: "Europe/Paris" },
      open: "members",
      works: /saved=timezone/,
    },
    "app/suppressions/actions.ts createSuppressionAction": {
      fields: { email: "another@example.net", reason: "manual" },
      works: /saved=created/,
    },
    "app/suppressions/actions.ts deleteSuppressionAction": {
      fields: { confirm: "yes", suppressionId: suppression.id },
      works: /saved=deleted/,
    },
    "app/suppressions/actions.ts importSuppressionsAction": {
      fields: { csv: csv("email,reason\nimported@example.net,manual\n") },
      works: /saved=imported/,
    },
    "app/suppressions/actions.ts updateSuppressionAction": {
      fields: { email: "blocked@example.net", reason: "bounced", suppressionId: suppression.id },
      works: /saved=updated/,
    },
    "app/templates/[templateId]/preview/actions.ts previewTemplateAction": {
      before: [template.id, { error: null }],
      fields: { data: "{}" },
      open: "members",
      works: new RegExp(`"error":null.*${MARK}|${MARK}.*"error":null`),
    },
    "app/templates/actions.ts createTemplateAction": {
      fields: templateFields,
      works: /saved=created/,
    },
    "app/templates/actions.ts deleteTemplateAction": {
      fields: { confirm: "yes", templateId: template.id },
      works: /saved=deleted/,
    },
    "app/templates/actions.ts duplicateTemplateAction": {
      fields: { templateId: template.id },
      works: /saved=duplicated/,
    },
    "app/templates/actions.ts publishTemplateAction": {
      fields: { templateId: template.id },
      works: /saved=published/,
    },
    "app/templates/actions.ts updateTemplateAction": {
      fields: { ...templateFields, templateId: template.id },
      works: /saved=updated/,
    },
    "app/webhooks/actions.ts addWebhookAction": {
      before: [{ error: null, signingSecret: null, url: "" }],
      fields: { url: "https://hooks.example.com/second" },
      works: /"error":null/,
    },
    "app/webhooks/actions.ts changeAddressAction": {
      before: [{ error: null, saved: false, url: "" }],
      fields: { url: "https://hooks.example.com/moved", webhookId: endpoint.id },
      works: /"saved":true/,
    },
    "app/webhooks/actions.ts deleteWebhookAction": {
      fields: { webhookId: endpoint.id },
      works: /saved=deleted/,
    },
    "app/webhooks/actions.ts replaceSecretAction": {
      before: [{ error: null, signingSecret: null }],
      fields: { confirm: "yes", webhookId: endpoint.id },
      works: /"signingSecret":"whsec_/,
    },
    "app/webhooks/actions.ts replayFailedWebhookEventsAction": {
      fields: { webhookId: endpoint.id },
      works: /sent=1&left=0&saved=replayed-all/,
    },
    "app/webhooks/actions.ts replayWebhookEventAction": {
      fields: { eventId: delivery!.id, webhookId: endpoint.id },
      works: /saved=replayed/,
    },
    "app/webhooks/actions.ts setWebhookEnabledAction": {
      fields: { enabled: "no", webhookId: endpoint.id },
      works: /saved=off/,
    },
    "unsubscribe/actions.ts unsubscribeAction": {
      fields: {
        token: createUnsubscribeToken({
          contactId: contact.id,
          email: "reader@example.net",
          orgId,
        }),
      },
      open: "anyone",
      works: /status=done/,
    },
  };
});

afterAll(() => {
  logged.mockRestore();
  setJobQueueProducer(null);
  globalThis.fetch = realFetch;
  delete (globalThis as { __PAPERBOY_ENV__?: unknown }).__PAPERBOY_ENV__;
  for (const name of Object.keys(process.env)) {
    if (!(name in previousEnvironment)) delete process.env[name];
  }
  Object.assign(process.env, previousEnvironment);
  local.close();
});

/** Every row of every table, as text, by where it is. */
function everything(): Map<string, string> {
  const rows = new Map<string, string>();
  const tables = local.sqlite
    .query("select name from sqlite_master where type = 'table' and name not like 'sqlite_%'")
    .all() as { name: string }[];
  for (const { name } of tables) {
    for (const row of local.sqlite.query(`select rowid as "@", * from "${name}"`).all()) {
      const { "@": id, ...values } = row as Record<string, unknown>;
      rows.set(`${name} ${id}`, JSON.stringify(values));
    }
  }
  return rows;
}

const UUID = /[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}/g;

/** IDs in records that have nothing to do with `outsider`. */
function idsHiddenFrom(outsider: ConsoleUser, rows: Map<string, string>): Set<string> {
  const others = [...rows.values()].filter(
    (row) => !row.includes(outsider.orgId) && !row.includes(outsider.id),
  );
  return new Set(others.flatMap((row) => row.match(UUID) ?? []));
}

/**
 * Tables with rows that were added, changed, or removed. An outsider may do what
 * they like in their own organisation, so for one only rows that belong to, or
 * mention, anybody else count.
 */
function changes(before: Map<string, string>, outsider?: ConsoleUser): string[] {
  const after = everything();
  const hidden = outsider && idsHiddenFrom(outsider, before);
  const changed = new Set<string>();
  for (const at of new Set([...before.keys(), ...after.keys()])) {
    const [was, is] = [before.get(at) ?? "", after.get(at) ?? ""];
    if (was === is) continue;
    if (outsider && (was + is).includes(outsider.orgId)) continue;
    if (outsider && was.includes(outsider.id)) continue;
    if (hidden && !was && !(is.match(UUID) ?? []).some((id) => hidden.has(id))) continue;
    changed.add(at.split(" ")[0]!);
  }
  return [...changed].sort();
}

/** Run an action as somebody, look at the result, and put the database back. */
async function as<T>(
  user: ConsoleUser | null,
  name: string,
  look: (reply: string, before: Map<string, string>) => T,
  fields = actions[name]!.fields,
): Promise<T> {
  const [file, exported] = [name.slice(0, name.lastIndexOf(" ")), name.split(" ").at(-1)!];
  const { before = [], plain } = actions[name]!;
  const exports = (await import(new URL(file, APP).pathname)) as Record<
    string,
    (...input: unknown[]) => Promise<unknown>
  >;
  signInAs(user);
  local.sqlite.exec("begin");
  try {
    const was = everything();
    const reply = await answer(() => exports[exported]!(...before, ...(plain ? [] : [form(fields ?? {})])));
    return look(reply, was);
  } finally {
    local.sqlite.exec("rollback");
    signInAs(null);
  }
}

test("the table names every server action there is", () => {
  const found = (readdirSync(APP, { recursive: true }) as string[])
    .filter((file) => file.endsWith(".ts"))
    .flatMap((file) => {
      const source = readFileSync(new URL(file, APP), "utf8");
      if (!/^"use server"/.test(source)) return [];
      return [...source.matchAll(/^export async function (\w+)/gm)].map(([, name]) => `${file} ${name}`);
    });
  expect(Object.keys(actions).sort()).toEqual(found.sort());
});

test("each does its job for the owner", async () => {
  const wrong: string[] = [];
  for (const [name, { works }] of Object.entries(actions)) {
    await as(owner, name, (reply) => {
      if (!works.test(reply)) wrong.push(`${name}: ${reply.slice(0, 200)}`);
    });
  }
  expect(wrong).toEqual([]);
});

test("none fails on something no form would send", async () => {
  const awkward: Record<string, Field | undefined> = {
    "a file": new File(["x"], "x.bin"),
    "a lone surrogate": "a\ud800b",
    "a NUL": "a\0b",
    nothing: undefined,
    "too much": "x".repeat(70_000),
  };
  const wrong: string[] = [];
  for (const [name, { fields = {} }] of Object.entries(actions)) {
    for (const field of Object.keys(fields)) {
      for (const [what, value] of Object.entries(awkward)) {
        const sent = Object.entries({ ...fields, [field]: value }).filter(([, given]) => given !== undefined);
        logged.mockClear();
        await as(owner, name, () => {}, Object.fromEntries(sent) as Record<string, Field>).catch((error) => {
          wrong.push(`${name}: ${what} as ${field}: ${error}`);
        });
        // An error that the code did not expect is logged, and the person told only to try again.
        if (logged.mock.calls.length > 0) wrong.push(`${name}: ${what} as ${field}: ${logged.mock.calls[0]}`);
      }
    }
  }
  expect(wrong).toEqual([]);
});

test("none does anything for somebody who is signed out", async () => {
  const wrong: string[] = [];
  for (const [name, { open }] of Object.entries(actions)) {
    if (open === "anyone") continue;
    await as(null, name, (reply, before) => {
      const changed = changes(before);
      if (!reply.startsWith("/sign-in") || changed.length) wrong.push(`${name}: ${reply} ${changed}`);
    });
  }
  expect(wrong).toEqual([]);
});

test("a member can only read", async () => {
  const wrong: string[] = [];
  for (const [name, { open, works }] of Object.entries(actions)) {
    if (open) continue;
    await as(member, name, (reply, before) => {
      const changed = changes(before);
      if (works.test(reply) || changed.length) wrong.push(`${name}: ${reply} ${changed}`);
    });
  }
  expect(wrong).toEqual([]);
});

test("the owner of another organisation can neither change nor see this one", async () => {
  const wrong: string[] = [];
  let aimed = 0;
  for (const [name, { before: first = [], fields = {}, open, works }] of Object.entries(actions)) {
    if (open === "anyone") continue;
    await as(stranger, name, (reply, before) => {
      const hidden = idsHiddenFrom(stranger, before);
      const sent = JSON.stringify([first, fields]).match(UUID) ?? [];
      const aim = sent.some((id) => hidden.has(id));
      if (aim) aimed += 1;
      const changed = changes(before, stranger);
      if (reply.includes(MARK) || changed.length || (aim && works.test(reply))) {
        wrong.push(`${name}: ${reply} ${changed}`);
      }
    });
  }
  expect(wrong).toEqual([]);
  expect(aimed).toBeGreaterThan(35);
});

const HOSTILE: Field[] = [
  "",
  "\0",
  "a\nb",
  "\ud800",
  "../../sign-out",
  "//evil.example/x",
  "__proto__",
  "x".repeat(70_000),
  new File(["\u00ff\u0000"], "x"),
];

test("no form can crash one or send the browser somewhere else", async () => {
  const wrong: string[] = [];
  for (const [name, { fields = {} }] of Object.entries(actions)) {
    const forms = Object.keys(fields).flatMap((field) => {
      const { [field]: _, ...others } = fields;
      return [others, ...HOSTILE.map((value) => ({ ...others, [field]: value }))];
    });
    for (const hostile of [{}, ...forms]) {
      logged.mockClear();
      await as(
        owner,
        name,
        (reply) => {
          const away = reply.startsWith("/") && new URL(reply, "https://p.test").origin !== "https://p.test";
          if (away) wrong.push(`${name} went to ${reply}`);
          for (const [line] of logged.mock.calls) {
            wrong.push(`${name} did not expect ${JSON.stringify(hostile).slice(0, 160)}: ${line}`);
          }
        },
        hostile,
      ).catch((error: Error) => {
        wrong.push(`${name} threw on ${JSON.stringify(hostile).slice(0, 160)}: ${error.message}`);
      });
    }
  }
  expect(wrong).toEqual([]);
});

test("sending the broadcast form again after its answer was lost makes no second one", async () => {
  const { createBroadcastAction } = await import("../src/app/app/broadcasts/actions");
  const ann = await signUp("Ann");
  const actor = { actorUserId: ann.id, orgId: ann.orgId };
  signInAs(ann);
  await local.db.update(orgs).set({ outboundProvider: "cloudflare-email" });
  const audience = await createAudience({ ...actor, payload: { name: "Readers" } });
  await createContact({ ...actor, audienceId: audience.id, payload: { email: "reader@example.net" } });
  const template = await createTemplate({ ...actor, payload: { name: "News", subject: "News", text: "News" } });
  await publishTemplate({ ...actor, templateId: template.id });
  const send = (attempt: string, name = "Edition", when = "2090-03-01T09:00") =>
    answer(() =>
      createBroadcastAction(
        form({
          attempt,
          audienceId: audience.id,
          consentConfirmed: "yes",
          delivery: when ? "scheduled" : "now",
          from: "news@sender.example.com",
          name,
          scheduledLocal: when,
          templateId: template.id,
        }),
      ),
    );
  const attempt = crypto.randomUUID();
  expect(await send(attempt)).toMatch(/success=scheduled/);
  expect(await send(attempt)).toMatch(/success=found/);
  // Neither a new time nor "now" has reached the first one, so do not say that it has.
  expect(await send(attempt, "Edition", "2090-04-01T09:00")).toMatch(/success=found/);
  expect(await send(attempt, "Edition", "")).toMatch(/success=found/);
  expect(await send(attempt, "Changed since")).toMatch(/error=already-created/);
  const made = () => local.db.select().from(broadcasts).where(eq(broadcasts.orgId, ann.orgId));
  expect(await made()).toHaveLength(1);
  expect(await send(crypto.randomUUID())).toMatch(/success=scheduled/);
  expect(await made()).toHaveLength(2);
});
