import { afterEach, beforeEach, expect, test } from "bun:test";
import type { LocalDatabase } from "../src/db/local";
import { createAudience, createContact, deleteUnsubscribedContacts } from "../src/lib/audiences";
import { shownBroadcastStatus } from "../src/lib/broadcast-core";
import {
  createBroadcast,
  getBroadcast,
  pauseBroadcast,
  processBroadcast,
  sendBroadcast,
  updateScheduledBroadcast,
} from "../src/lib/broadcasts";
import { createTopLevelContact, updateTopLevelContact } from "../src/lib/segments";
import { createTemplate, publishTemplate } from "../src/lib/templates";
import { installD1TestDatabase, leaseHonouringQueue, seedOrgUsers } from "./d1-test-helpers";

let local: LocalDatabase;
const orgId = crypto.randomUUID();
const actorUserId = crypto.randomUUID();
const now = new Date("2026-10-10T10:00:00.000Z");
const principal = { actorUserId, apiKeyId: null, environment: "test" as const, orgId, scopes: null };
const dependencies = {
  now: () => now,
  unsubscribeUrl: (id: string) => `https://paperboy.test/unsubscribe?c=${id}`,
};

beforeEach(async () => {
  local = installD1TestDatabase();
  await seedOrgUsers(local, {
    members: [{ orgId, role: "admin", userId: actorUserId }],
    orgs: [orgId],
  });
});

afterEach(() => {
  local.close();
});

async function seedBroadcastSources(emails: string[]) {
  const audience = await createAudience({ actorUserId, orgId, payload: { name: "Readers" } });
  const ids = new Map<string, string>();
  for (const email of emails) {
    const contact = await createContact({
      actorUserId,
      audienceId: audience.id,
      orgId,
      payload: { email },
    });
    ids.set(email, contact.id);
  }
  const template = await createTemplate({
    actorUserId,
    orgId,
    payload: { name: "Weekly", subject: "Weekly", text: "News" },
  });
  await publishTemplate({ actorUserId, orgId, templateId: template.id });
  return { audienceId: audience.id, ids, templateId: template.id };
}

test("a contact opted out after scheduling is not mailed", async () => {
  const { audienceId, ids, templateId } = await seedBroadcastSources([
    "stays@example.net",
    "listed@example.net",
    "moved@example.net",
    "everywhere@example.net",
  ]);
  const broadcast = await createBroadcast(
    {
      payload: {
        audience_id: audienceId,
        from: "news@example.com",
        name: "Issue",
        scheduled_for: "2026-10-11T10:00:00.000Z",
        template_id: templateId,
      },
      principal,
    },
    dependencies,
  );
  expect(broadcast.progress.total).toBe(4);

  // The contact on the list itself.
  await updateTopLevelContact({
    actorUserId,
    contactId: ids.get("listed@example.net")!,
    orgId,
    payload: { unsubscribed: true },
  });
  // The same person, whose address changed first.
  await updateTopLevelContact({
    actorUserId,
    contactId: ids.get("moved@example.net")!,
    orgId,
    payload: { email: "new-address@example.net", unsubscribed: true },
  });
  // The organisation-wide record for an address that is also on the list.
  await createTopLevelContact({
    actorUserId,
    orgId,
    payload: { email: "everywhere@example.net", unsubscribed: true },
  });

  await sendBroadcast({ actorUserId, broadcastId: broadcast.id, orgId, payload: {} }, dependencies);
  const queue = leaseHonouringQueue(local);
  await processBroadcast({ broadcastId: broadcast.id, orgId }, { now: () => now, queue });

  expect(queue.calls.map((call) => (call.payload as { to: string[] }).to)).toEqual([
    ["stays@example.net"],
  ]);
});

test("a new broadcast leaves out addresses opted out organisation-wide", async () => {
  const { audienceId, templateId } = await seedBroadcastSources([
    "stays@example.net",
    "everywhere@example.net",
  ]);
  const everywhere = await createTopLevelContact({
    actorUserId,
    orgId,
    payload: { email: "everywhere@example.net", unsubscribed: true },
  });
  const create = async () => {
    const queue = leaseHonouringQueue(local);
    const { progress } = await createBroadcast(
      {
        payload: {
          audience_id: audienceId,
          from: "news@example.com",
          name: "Issue",
          template_id: templateId,
        },
        principal,
      },
      { ...dependencies, queue },
    );
    return progress;
  };
  expect(await create()).toMatchObject({ queued: 1, suppressed: 0, total: 1 });

  await updateTopLevelContact({
    actorUserId,
    contactId: everywhere.id,
    orgId,
    payload: { unsubscribed: false },
  });
  expect(await create()).toMatchObject({ queued: 2, suppressed: 0, total: 2 });
});

test("checking opt-outs looks contacts up by index", async () => {
  const { audienceId, templateId } = await seedBroadcastSources(["reader@example.net"]);
  const sources = new Set<string>();
  const query = local.sqlite.query.bind(local.sqlite);
  local.sqlite.query = ((source: string) => {
    if (/from "contacts"/.test(source) && source.includes("unsubscribed_at")) sources.add(source);
    return query(source);
  }) as typeof local.sqlite.query;
  await createBroadcast(
    {
      payload: {
        audience_id: audienceId,
        from: "news@example.com",
        name: "Issue",
        template_id: templateId,
      },
      principal,
    },
    { ...dependencies, queue: leaseHonouringQueue(local) },
  );
  local.sqlite.query = query as typeof local.sqlite.query;

  const plans = [...sources].map((source) =>
    (query(`explain query plan ${source}`).all() as { detail: string }[])
      .map((step) => step.detail)
      .filter((detail) => /^(SCAN|SEARCH) (contacts|org_contacts)/.test(detail)),
  );
  // The recipient snapshot, then the check before the send.
  expect(plans).toHaveLength(2);
  for (const step of plans.flat()) expect(step).toMatch(/^SEARCH .*\((id|audience_id|org_id)=\?/);
  // By audience, and then never again without an address or an ID.
  expect(plans[0]).toHaveLength(2);
  for (const step of plans[1]) expect(step).toMatch(/\(id=\?\)|AND email=\?\)/);
});

test("deleting somebody who opted out leaves planned broadcasts as they were", async () => {
  const { audienceId, ids, templateId } = await seedBroadcastSources(["stays@example.net", "leaves@example.net"]);
  const { id: broadcastId } = await createBroadcast(
    {
      payload: {
        audience_id: audienceId,
        from: "news@example.com",
        name: "Issue",
        scheduled_for: "2026-12-11T10:00:00.000Z",
        template_id: templateId,
      },
      principal,
    },
    dependencies,
  );
  await updateTopLevelContact({
    actorUserId,
    contactId: ids.get("leaves@example.net")!,
    orgId,
    payload: { unsubscribed: true },
  });
  expect(await deleteUnsubscribedContacts({ actorUserId, audienceId, orgId })).toEqual({ deleted: 1 });

  const planned = await getBroadcast({ actorUserId, broadcastId, orgId });
  expect(planned.progress).toMatchObject({ pending: 1, suppressed: 1 });
  expect(shownBroadcastStatus(planned)).toBe("scheduled");
  // Paused, it would go out at once when resumed.
  await expect(pauseBroadcast({ actorUserId, broadcastId, orgId })).rejects.toMatchObject({
    code: "INVALID_TRANSITION",
  });
  const edited = await updateScheduledBroadcast(
    { actorUserId, broadcastId, orgId, payload: { subject: "Corrected" } },
    dependencies,
  );
  expect(edited.templateSubject).toBe("Corrected");

  await sendBroadcast({ actorUserId, broadcastId, orgId, payload: {} }, dependencies);
  const queue = leaseHonouringQueue(local);
  await processBroadcast({ broadcastId, orgId }, { now: () => now, queue });
  expect(queue.calls.map((call) => (call.payload as { to: string[] }).to)).toEqual([["stays@example.net"]]);
});
