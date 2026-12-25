import { afterEach, beforeEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import type { LocalDatabase } from "../src/db/local";
import {
  broadcastRecipients,
  broadcasts,
  contacts,
  domainDkimKeys,
  domains,
  emailSuppressions,
  events,
  messages,
  orgs,
  users,
} from "../src/db/schema";
import { dkimKeysByDomainIds } from "../src/lib/dkim";
import { deleteDomain } from "../src/lib/domains";
import {
  ensureDefaultOrganization,
  normalizeInviteEmail,
  renameOrganization,
} from "../src/lib/organizations";
import {
  createAudience,
  createContact,
  deleteAudience,
  deleteContact,
  deleteUnsubscribedContacts,
  getActiveAudienceContacts,
  listAudiences,
  updateAudience,
} from "../src/lib/audiences";
import {
  createAutomation,
  duplicateAutomation,
  stopAutomation,
} from "../src/lib/automations";
import {
  listBroadcastClickedLinks,
  listBroadcastRecipients,
  sendBroadcast,
} from "../src/lib/broadcasts";
import {
  createContactProperty,
  createSegment,
  createTopLevelContact,
  createTopic,
  deleteContactProperty,
  deleteSegment,
  deleteTopLevelContact,
  deleteTopic,
  listSegments,
  listTopLevelContacts,
  updateSegment,
  updateTopic,
} from "../src/lib/segments";
import {
  createSuppression,
  deleteSuppression,
  importSuppressions,
  listSuppressions,
  updateSuppression,
} from "../src/lib/suppressions";
import { installD1TestDatabase, seedOrgUsers } from "./d1-test-helpers";

let local: LocalDatabase;

beforeEach(() => {
  local = installD1TestDatabase();
});
afterEach(() => local.close());

test("batched audience, segment, and contact listings return exact counts and memberships", async () => {
  const orgId = crypto.randomUUID();
  const adminId = crypto.randomUUID();
  await seedOrgUsers(local, {
    members: [{ orgId, role: "admin", userId: adminId }],
    orgs: [orgId],
  });

  const a1 = await createAudience({ actorUserId: adminId, orgId, payload: { name: "Alpha" } });
  const a2 = await createAudience({ actorUserId: adminId, orgId, payload: { name: "Beta" } });
  await createContact({ actorUserId: adminId, audienceId: a1.id, orgId, payload: { email: "one@example.net" } });
  await createContact({ actorUserId: adminId, audienceId: a1.id, orgId, payload: { email: "two@example.net" } });
  await local.db
    .update(contacts)
    .set({ unsubscribedAt: new Date() })
    .where(eq(contacts.email, "two@example.net"));

  const listedAudiences = await listAudiences({ actorUserId: adminId, orgId });
  const byName = new Map(listedAudiences.map((a) => [a.name, a]));
  expect(byName.get("Alpha")).toMatchObject({ activeContactCount: 1, contactCount: 2 });
  expect(byName.get("Beta")).toMatchObject({ activeContactCount: 0, contactCount: 0 });
  expect(a2.contactCount).toBe(0);

  const s1 = await createSegment({ actorUserId: adminId, orgId, payload: { name: "VIP" } });
  const s2 = await createSegment({ actorUserId: adminId, orgId, payload: { name: "Empty" } });
  const t1 = await createTopic({
    actorUserId: adminId,
    orgId,
    payload: { default_subscription: "opt_in", name: "Digest" },
  });
  await createTopLevelContact({
    actorUserId: adminId,
    orgId,
    payload: {
      email: "vip@example.net",
      segments: [{ id: s1.id }],
      topics: [{ id: t1.id, subscription: "opt_in" }],
    },
  });

  const listedSegments = await listSegments({ actorUserId: adminId, orgId });
  const segById = new Map(listedSegments.map((s) => [s.id, s.contactCount]));
  expect(segById.get(s1.id)).toBe(1);
  expect(segById.get(s2.id)).toBe(0);

  const topContacts = await listTopLevelContacts({ actorUserId: adminId, orgId });
  const vip = topContacts.find((c) => c.email === "vip@example.net");
  expect(vip?.segments.map((s) => s.id)).toEqual([s1.id]);
  expect(vip?.topics).toEqual([{ id: t1.id, name: "Digest", subscription: "opt_in" }]);
});

test("suppressions unsubscribe top-level contacts, propagate on update, and update timestamps on unsubscribed escalation", async () => {
  const orgId = crypto.randomUUID();
  const adminId = crypto.randomUUID();
  await seedOrgUsers(local, {
    members: [{ orgId, role: "admin", userId: adminId }],
    orgs: [orgId],
  });

  const topContact = await createTopLevelContact({
    actorUserId: adminId,
    orgId,
    payload: { email: "top@example.net" },
  });
  const secondContact = await createTopLevelContact({
    actorUserId: adminId,
    orgId,
    payload: { email: "second@example.net" },
  });
  expect(topContact.unsubscribedAt).toBeNull();

  const t1 = new Date("2026-10-01T00:00:00.000Z");
  const t2 = new Date("2026-10-02T00:00:00.000Z");
  const t3 = new Date("2026-10-03T00:00:00.000Z");

  // 1. Creating an unsubscribed suppression unsubscribes top-level contacts too.
  await createSuppression({
    actorUserId: adminId,
    now: t1,
    orgId,
    payload: { email: "top@example.net", reason: "unsubscribed" },
  });
  const [topAfterCreate] = await local.db
    .select({ unsubscribedAt: contacts.unsubscribedAt })
    .from(contacts)
    .where(eq(contacts.id, topContact.id));
  expect(topAfterCreate?.unsubscribedAt?.toISOString()).toBe(t1.toISOString());

  // 2. Updating a manual suppression to unsubscribed marks matching contacts unsubscribed.
  const manual = await createSuppression({
    actorUserId: adminId,
    now: t1,
    orgId,
    payload: { email: "second@example.net", reason: "manual" },
  });
  await updateSuppression({
    actorUserId: adminId,
    now: t2,
    orgId,
    payload: { reason: "unsubscribed" },
    suppressionId: manual.id,
  });
  const [secondAfterUpdate] = await local.db
    .select({ unsubscribedAt: contacts.unsubscribedAt })
    .from(contacts)
    .where(eq(contacts.id, secondContact.id));
  expect(secondAfterUpdate?.unsubscribedAt?.toISOString()).toBe(t2.toISOString());

  // 3. CSV import escalating manual -> unsubscribed and unsubscribed -> bounced refreshes updatedAt.
  const manualForImport = await createSuppression({
    actorUserId: adminId,
    now: t1,
    orgId,
    payload: { email: "escalate@example.net", reason: "manual" },
  });
  await importSuppressions({
    actorUserId: adminId,
    csv: "email,reason\nescalate@example.net,unsubscribed\nsecond@example.net,bounced\n",
    now: t3,
    orgId,
  });
  const [escalatedToUnsub] = await local.db
    .select()
    .from(emailSuppressions)
    .where(eq(emailSuppressions.id, manualForImport.id));
  expect(escalatedToUnsub?.reason).toBe("unsubscribed");
  expect(escalatedToUnsub?.updatedAt.toISOString()).toBe(t3.toISOString());

  const [escalatedToBounce] = await local.db
    .select()
    .from(emailSuppressions)
    .where(eq(emailSuppressions.id, manual.id));
  expect(escalatedToBounce?.reason).toBe("bounced");
  expect(escalatedToBounce?.updatedAt.toISOString()).toBe(t3.toISOString());
});

test("stopAutomation preserves stored connections and duplicateAutomation keeps valid UTF-16", async () => {
  const orgId = crypto.randomUUID();
  const adminId = crypto.randomUUID();
  await seedOrgUsers(local, {
    members: [{ orgId, role: "admin", userId: adminId }],
    orgs: [orgId],
  });

  const created = await createAutomation({
    actorUserId: adminId,
    orgId,
    payload: {
      connections: [{ from: "trigger", to: "send" }],
      name: `${"a".repeat(111)}🚀`,
      status: "enabled",
      steps: [
        { event: "user.signed_up", key: "trigger", type: "trigger" },
        { key: "send", type: "send_email" },
      ],
    },
  });
  expect(created.connections).toEqual([{ from: "trigger", to: "send" }]);

  const stopped = await stopAutomation({
    actorUserId: adminId,
    automationId: created.id,
    orgId,
  });
  expect(stopped.status).toBe("disabled");
  expect(stopped.connections).toEqual([{ from: "trigger", to: "send" }]);

  const copied = await duplicateAutomation({
    actorUserId: adminId,
    automationId: created.id,
    orgId,
  });
  expect(copied.name.length).toBeLessThanOrEqual(120);
  expect(copied.name.isWellFormed()).toBe(true);
});

test("broadcast recipient bounce filtering excludes non-bounced rows and clicked links decode HTML entities", async () => {
  const orgId = crypto.randomUUID();
  const adminId = crypto.randomUUID();
  await seedOrgUsers(local, {
    members: [{ orgId, role: "admin", userId: adminId }],
    orgs: [orgId],
  });

  const broadcastId = crypto.randomUUID();
  const deliveredMsgId = crypto.randomUUID();
  const hardBounceMsgId = crypto.randomUUID();

  await local.db.insert(broadcasts).values({
    createdByUserId: adminId,
    environment: "test",
    from: "news@example.com",
    id: broadcastId,
    name: "Entity links",
    orgId,
    status: "completed",
    templateHtml: '<p><a href="https://example.com/read?a=1&amp;b=2">Read</a></p>',
    templateName: "Entity links",
    templateSubject: "Links",
    templateText: null,
  });
  await local.db.insert(messages).values([
    {
      from: "news@example.com",
      id: deliveredMsgId,
      orgId,
      subject: "Links",
      textBody: "Hi",
      to: ["ok@example.net"],
    },
    {
      from: "news@example.com",
      id: hardBounceMsgId,
      orgId,
      subject: "Links",
      textBody: "Hi",
      to: ["dead@example.net"],
    },
  ]);
  await local.db.insert(broadcastRecipients).values([
    {
      broadcastId,
      email: "ok@example.net",
      messageId: deliveredMsgId,
      position: 0,
      status: "queued",
    },
    {
      broadcastId,
      email: "dead@example.net",
      messageId: hardBounceMsgId,
      position: 1,
      status: "queued",
    },
  ]);
  await local.db.insert(events).values([
    {
      data: { url: "https://example.com/read?a=1&b=2" },
      messageId: deliveredMsgId,
      type: "clicked",
    },
    {
      data: { url: "https://example.com/read?a=1&b=2" },
      messageId: hardBounceMsgId,
      type: "clicked",
    },
    {
      data: { classification: "hard_bounce", status: "5.1.1" },
      messageId: hardBounceMsgId,
      type: "bounced",
    },
  ]);

  // bounceType=undetermined must NOT match non-bounced recipients.
  const undetermined = await listBroadcastRecipients({
    actorUserId: adminId,
    bounceType: "undetermined",
    broadcastId,
    orgId,
  });
  expect(undetermined).toEqual([]);

  // bounceType=permanent matches DSN hard_bounce classification.
  const permanent = await listBroadcastRecipients({
    actorUserId: adminId,
    bounceType: "permanent",
    broadcastId,
    orgId,
  });
  expect(permanent.map((r) => r.email)).toEqual(["dead@example.net"]);

  // Clicked link matches decoded URL with query parameters across recipients.
  const clickedLinks = await listBroadcastClickedLinks({
    actorUserId: adminId,
    broadcastId,
    orgId,
  });
  expect(clickedLinks).toEqual([
    {
      clickCount: 2,
      uniqueClicks: 2,
      url: "https://example.com/read?a=1&b=2",
    },
  ]);

  // sendBroadcast enforces strict RFC 3339 calendar validation (rejects Feb 30 rollover)
  // and checks membership before broadcast ID format validation.
  await expect(
    sendBroadcast({
      actorUserId: adminId,
      broadcastId,
      orgId,
      payload: { scheduled_at: "2027-02-30T00:00:00Z" },
    }),
  ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
  await expect(
    sendBroadcast({
      actorUserId: crypto.randomUUID(),
      broadcastId: "not-a-uuid",
      orgId,
      payload: {},
    }),
  ).rejects.toMatchObject({ code: "MEMBERSHIP_REQUIRED" });
});

test("dkimKeysByDomainIds scales past D1 100-parameter limit and normalizeInviteEmail rejects malformed addresses", async () => {
  const orgId = crypto.randomUUID();
  const adminId = crypto.randomUUID();
  await seedOrgUsers(local, {
    members: [{ orgId, role: "admin", userId: adminId }],
    orgs: [orgId],
  });

  const domainIds: string[] = [];
  for (let i = 0; i < 110; i += 1) {
    const id = crypto.randomUUID();
    domainIds.push(id);
    await local.db.insert(domains).values({
      id,
      name: `mail${i}.example.com`,
      orgId,
    });
  }
  await local.db.insert(domainDkimKeys).values({
    domainId: domainIds[109],
    encryptedPrivateKey: "v1.stub",
    publicKey: "pub",
    selector: "pb20261225aaaa",
    status: "pending",
  });

  const map = await dkimKeysByDomainIds(domainIds);
  expect(map.get(domainIds[109])?.length).toBe(1);
  expect(map.get(domainIds[0])).toBeUndefined();

  expect(normalizeInviteEmail("Ada@Example.com")).toBe("ada@example.com");
  expect(normalizeInviteEmail("ada\u0000@example.com")).toBeNull();
  expect(normalizeInviteEmail("ada..lovelace@example.com")).toBeNull();
  expect(normalizeInviteEmail(".ada@example.com")).toBeNull();
  expect(normalizeInviteEmail("ada@.example.com")).toBeNull();
  expect(normalizeInviteEmail("<ada@example.com>")).toBeNull();
  expect(normalizeInviteEmail("Ada <ada@example.com>")).toBeNull();
  expect(normalizeInviteEmail("ada@exa<script>mple.com")).toBeNull();
  expect(normalizeInviteEmail("ada@example.com;evil")).toBeNull();
  expect(normalizeInviteEmail("ada@example.com\t")).toBeNull();
  expect(normalizeInviteEmail("\u000bada@example.com")).toBeNull();
  expect(normalizeInviteEmail("ada@example.com\r\n")).toBeNull();
  expect(normalizeInviteEmail(`${"a".repeat(65)}@example.com`)).toBeNull();

  // ensureDefaultOrganization strips ASCII control characters from default workspace names.
  const controlUserId = crypto.randomUUID();
  await local.db.insert(users).values({
    email: "ctrl@example.com",
    id: controlUserId,
    name: "Ada\r\n\tLovelace\u0000",
  });
  const provisioned = await ensureDefaultOrganization({
    id: controlUserId,
    name: "Ada\r\n\tLovelace\u0000",
  });
  const [createdOrg] = await local.db
    .select({ name: orgs.name })
    .from(orgs)
    .where(eq(orgs.id, provisioned.defaultOrgId));
  expect(createdOrg?.name).toBe("Ada Lovelace's workspace");
});

test("listAudiences, listSegments, listSuppressions, and getActiveAudienceContacts run in a single D1 batch", async () => {
  const orgId = crypto.randomUUID();
  const adminId = crypto.randomUUID();
  await seedOrgUsers(local, {
    members: [{ orgId, role: "admin", userId: adminId }],
    orgs: [orgId],
  });

  const audience = await createAudience({
    actorUserId: adminId,
    orgId,
    payload: { name: "Single Batch" },
  });
  await createContact({
    actorUserId: adminId,
    audienceId: audience.id,
    orgId,
    payload: { email: "active@example.net" },
  });
  await createSegment({
    actorUserId: adminId,
    orgId,
    payload: { name: "All Active" },
  });
  await createSuppression({
    actorUserId: adminId,
    orgId,
    payload: { email: "blocked@example.net", reason: "manual" },
  });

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
    const reset = () => {
      batchCalls = 0;
      standaloneStatements = 0;
    };

    reset();
    const audRows = await listAudiences({ actorUserId: adminId, orgId });
    expect(batchCalls).toBe(1);
    expect(standaloneStatements).toBe(0);
    expect(audRows[0]?.activeContactCount).toBe(1);

    reset();
    const segRows = await listSegments({ actorUserId: adminId, orgId });
    expect(batchCalls).toBe(1);
    expect(standaloneStatements).toBe(0);
    expect(segRows[0]?.contactCount).toBe(0);

    reset();
    const supRows = await listSuppressions({ actorUserId: adminId, orgId });
    expect(batchCalls).toBe(1);
    expect(standaloneStatements).toBe(0);
    expect(supRows).toHaveLength(1);

    reset();
    const activeContacts = await getActiveAudienceContacts({
      audienceId: audience.id,
      orgId,
    });
    expect(batchCalls).toBe(1);
    expect(standaloneStatements).toBe(0);
    expect(activeContacts.map((c) => c.email)).toEqual(["active@example.net"]);
  } finally {
    (local.db as unknown as { batch: typeof local.db.batch }).batch = originalBatch;
    local.sqlite.query = originalQuery;
  }

  // Non-member authorization still runs before invalid suppression list filters fail.
  await expect(
    listSuppressions({
      actorUserId: crypto.randomUUID(),
      filter: { query: "bad\nquery" },
      orgId,
    }),
  ).rejects.toMatchObject({ code: "MEMBERSHIP_REQUIRED" });
});

test("renameOrganization and deleteDomain run in a single D1 batch and enforce auth precedence", async () => {
  const orgId = crypto.randomUUID();
  const ownerId = crypto.randomUUID();
  const memberId = crypto.randomUUID();
  await seedOrgUsers(local, {
    members: [
      { orgId, role: "owner", userId: ownerId },
      { orgId, role: "member", userId: memberId },
    ],
    orgs: [orgId],
  });
  const domainId = crypto.randomUUID();
  await local.db.insert(domains).values({
    id: domainId,
    name: "batch-delete.example.com",
    orgId,
  });

  // Member cannot rename or delete, and invalid name checks authorization first.
  await expect(
    renameOrganization({ actorUserId: memberId, name: "New Name", orgId }),
  ).rejects.toThrow();
  await expect(
    renameOrganization({ actorUserId: memberId, name: "", orgId }),
  ).rejects.toMatchObject({ code: "FORBIDDEN" });
  await expect(
    deleteDomain({ actorUserId: memberId, domainId, orgId }),
  ).rejects.toMatchObject({ code: "FORBIDDEN" });
  // Domain was NOT deleted by the unauthorized member call.
  expect(
    await local.db.select({ id: domains.id }).from(domains).where(eq(domains.id, domainId)),
  ).toHaveLength(1);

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
    const renamed = await renameOrganization({
      actorUserId: ownerId,
      name: "Renamed Workspace",
      orgId,
    });
    expect(renamed.name).toBe("Renamed Workspace");
    expect(batchCalls).toBe(1);
    expect(standaloneStatements).toBe(0);

    batchCalls = 0;
    standaloneStatements = 0;
    await deleteDomain({ actorUserId: ownerId, domainId, orgId });
    expect(batchCalls).toBe(1);
    expect(standaloneStatements).toBe(0);
  } finally {
    (local.db as unknown as { batch: typeof local.db.batch }).batch = originalBatch;
    local.sqlite.query = originalQuery;
  }
});

test("audience, segment, topic, contact property, and suppression mutations commit in atomic D1 batches", async () => {
  const orgId = crypto.randomUUID();
  const adminId = crypto.randomUUID();
  const memberId = crypto.randomUUID();
  await seedOrgUsers(local, {
    members: [
      { orgId, role: "admin", userId: adminId },
      { orgId, role: "member", userId: memberId },
    ],
    orgs: [orgId],
  });

  const audience = await createAudience({
    actorUserId: adminId,
    orgId,
    payload: { name: "Batch Audience" },
  });
  const contact = await createContact({
    actorUserId: adminId,
    audienceId: audience.id,
    orgId,
    payload: { email: "one@example.net" },
  });
  const unsubContact = await createContact({
    actorUserId: adminId,
    audienceId: audience.id,
    orgId,
    payload: { email: "unsub@example.net" },
  });
  await local.db
    .update(contacts)
    .set({ unsubscribedAt: new Date() })
    .where(eq(contacts.id, unsubContact.id));
  const segment = await createSegment({
    actorUserId: adminId,
    orgId,
    payload: { name: "Batch Segment" },
  });
  const topic = await createTopic({
    actorUserId: adminId,
    orgId,
    payload: { default_subscription: "opt_in", name: "Batch Topic" },
  });
  const prop = await createContactProperty({
    actorUserId: adminId,
    orgId,
    payload: { key: "tier", type: "string" },
  });
  const topContact = await createTopLevelContact({
    actorUserId: adminId,
    orgId,
    payload: { email: "top@example.net" },
  });
  const suppression = await createSuppression({
    actorUserId: adminId,
    orgId,
    payload: { email: "sup@example.net", reason: "manual" },
  });

  // Unauthorized member cannot mutate or delete any resource.
  await expect(
    updateAudience({ actorUserId: memberId, audienceId: audience.id, orgId, payload: { name: "No" } }),
  ).rejects.toMatchObject({ code: "FORBIDDEN" });
  await expect(
    deleteAudience({ actorUserId: memberId, audienceId: audience.id, orgId }),
  ).rejects.toMatchObject({ code: "FORBIDDEN" });
  await expect(
    deleteContact({ actorUserId: memberId, audienceId: audience.id, contactId: contact.id, orgId }),
  ).rejects.toMatchObject({ code: "FORBIDDEN" });
  await expect(
    deleteUnsubscribedContacts({ actorUserId: memberId, audienceId: audience.id, orgId }),
  ).rejects.toMatchObject({ code: "FORBIDDEN" });
  await expect(
    updateSegment({ actorUserId: memberId, orgId, payload: { name: "No" }, segmentId: segment.id }),
  ).rejects.toMatchObject({ code: "FORBIDDEN" });
  await expect(
    deleteSegment({ actorUserId: memberId, orgId, segmentId: segment.id }),
  ).rejects.toMatchObject({ code: "FORBIDDEN" });
  await expect(
    updateTopic({ actorUserId: memberId, orgId, payload: { name: "No" }, topicId: topic.id }),
  ).rejects.toMatchObject({ code: "FORBIDDEN" });
  await expect(
    deleteTopic({ actorUserId: memberId, orgId, topicId: topic.id }),
  ).rejects.toMatchObject({ code: "FORBIDDEN" });
  await expect(
    deleteContactProperty({ actorUserId: memberId, orgId, propertyId: prop.id }),
  ).rejects.toMatchObject({ code: "FORBIDDEN" });
  await expect(
    deleteTopLevelContact({ actorUserId: memberId, contactId: topContact.id, orgId }),
  ).rejects.toMatchObject({ code: "FORBIDDEN" });
  await expect(
    deleteSuppression({ actorUserId: memberId, orgId, suppressionId: suppression.id }),
  ).rejects.toMatchObject({ code: "FORBIDDEN" });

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
  const reset = () => {
    batchCalls = 0;
    standaloneStatements = 0;
  };
  try {
    reset();
    const renamedAud = await updateAudience({
      actorUserId: adminId,
      audienceId: audience.id,
      orgId,
      payload: { name: "Renamed Audience" },
    });
    expect(renamedAud.name).toBe("Renamed Audience");
    expect(renamedAud.contactCount).toBe(2);
    expect(batchCalls).toBe(1);
    expect(standaloneStatements).toBe(0);

    reset();
    const cleared = await deleteUnsubscribedContacts({
      actorUserId: adminId,
      audienceId: audience.id,
      orgId,
    });
    expect(cleared.deleted).toBe(1);
    expect(batchCalls).toBe(1);
    expect(standaloneStatements).toBe(0);

    reset();
    await deleteContact({
      actorUserId: adminId,
      audienceId: audience.id,
      contactId: contact.id,
      orgId,
    });
    expect(batchCalls).toBe(1);
    expect(standaloneStatements).toBe(0);

    reset();
    await deleteAudience({ actorUserId: adminId, audienceId: audience.id, orgId });
    expect(batchCalls).toBe(1);
    expect(standaloneStatements).toBe(0);

    reset();
    const renamedSeg = await updateSegment({
      actorUserId: adminId,
      orgId,
      payload: { name: "Renamed Segment" },
      segmentId: segment.id,
    });
    expect(renamedSeg.name).toBe("Renamed Segment");
    expect(batchCalls).toBe(1);
    expect(standaloneStatements).toBe(0);

    reset();
    await deleteSegment({ actorUserId: adminId, orgId, segmentId: segment.id });
    expect(batchCalls).toBe(1);
    expect(standaloneStatements).toBe(0);

    reset();
    const renamedTopic = await updateTopic({
      actorUserId: adminId,
      orgId,
      payload: { name: "Renamed Topic" },
      topicId: topic.id,
    });
    expect(renamedTopic.name).toBe("Renamed Topic");
    expect(batchCalls).toBe(1);
    expect(standaloneStatements).toBe(0);

    reset();
    await deleteTopic({ actorUserId: adminId, orgId, topicId: topic.id });
    expect(batchCalls).toBe(1);
    expect(standaloneStatements).toBe(0);

    reset();
    await deleteContactProperty({ actorUserId: adminId, orgId, propertyId: prop.id });
    expect(batchCalls).toBe(1);
    expect(standaloneStatements).toBe(0);

    reset();
    await deleteTopLevelContact({ actorUserId: adminId, contactId: topContact.id, orgId });
    expect(batchCalls).toBe(1);
    expect(standaloneStatements).toBe(0);

    reset();
    const updatedSup = await updateSuppression({
      actorUserId: adminId,
      orgId,
      payload: { reason: "bounced" },
      suppressionId: suppression.id,
    });
    expect(updatedSup.reason).toBe("bounced");
    expect(batchCalls).toBe(2);
    expect(standaloneStatements).toBe(0);

    reset();
    const importedSup = await importSuppressions({
      actorUserId: adminId,
      csv: "email,reason\nimported@example.net,manual\n",
      orgId,
    });
    expect(importedSup.created).toBe(1);
    expect(batchCalls).toBe(2);
    expect(standaloneStatements).toBe(0);

    reset();
    await deleteSuppression({
      actorUserId: adminId,
      orgId,
      suppressionId: suppression.id,
    });
    expect(batchCalls).toBe(1);
    expect(standaloneStatements).toBe(0);
  } finally {
    (local.db as unknown as { batch: typeof local.db.batch }).batch = originalBatch;
    local.sqlite.query = originalQuery;
  }
});
