import { afterEach, beforeEach, expect, test } from "bun:test";
import { and, eq } from "drizzle-orm";
import type { LocalDatabase } from "../src/db/local";
import {
  audiences,
  contactImports,
  contactProperties,
  contacts,
  emailSuppressions,
  orgMembers,
} from "../src/db/schema";
import { AuthorizationError } from "../src/lib/authorization";
import { createAudience, getActiveAudienceContacts, importContacts } from "../src/lib/audiences";
import { SegmentError } from "../src/lib/segment-core";
import {
  addContactToSegment,
  createContactImport,
  createContactProperty,
  createSegment,
  createTopLevelContact,
  createTopic,
  deleteSegment,
  deleteTopLevelContact,
  getContactImport,
  getSegment,
  getTopLevelContact,
  getTopic,
  listTopLevelContacts,
  removeContactFromSegment,
  removeContactTopic,
  setContactTopic,
  updateContactProperty,
  updateSegment,
  updateTopLevelContact,
  updateTopic,
  updateContactTopics,
} from "../src/lib/segments";
import {
  handleCreateContactImportRequest,
  handleListContactsRequest,
  segmentApiServices,
} from "../src/lib/segment-http";
import {
  installD1TestDatabase,
  interleaveBeforeNextBatch,
  rejection,
  seedOrgUsers,
} from "./d1-test-helpers";

let local: LocalDatabase;
let orgId: string;
let otherOrgId: string;
let adminId: string;
let memberId: string;
let outsiderId: string;

beforeEach(async () => {
  local = installD1TestDatabase();
  orgId = crypto.randomUUID();
  otherOrgId = crypto.randomUUID();
  adminId = crypto.randomUUID();
  memberId = crypto.randomUUID();
  outsiderId = crypto.randomUUID();
  await seedOrgUsers(local, {
    members: [
      { orgId, role: "admin", userId: adminId },
      { orgId, role: "member", userId: memberId },
      { orgId: otherOrgId, role: "admin", userId: outsiderId },
    ],
    orgs: [orgId, otherOrgId],
  });
});

afterEach(() => local.close());

test("segments, topics, and top-level contacts enforce CRUD, tenant isolation, and unsubscribe suppressions", async () => {
  const segA = await createSegment({
    actorUserId: adminId,
    orgId,
    payload: { name: "VIPs" },
  });
  const segB = await createSegment({
    actorUserId: adminId,
    orgId,
    payload: { name: "Beta" },
  });
  const topicA = await createTopic({
    actorUserId: adminId,
    orgId,
    payload: { default_subscription: "opt_in", name: "Product News" },
  });
  const topicB = await createTopic({
    actorUserId: adminId,
    orgId,
    payload: { default_subscription: "opt_out", name: "Alerts" },
  });
  const otherOrgSeg = await createSegment({
    actorUserId: outsiderId,
    orgId: otherOrgId,
    payload: { name: "Other Org" },
  });

  // Cross-tenant segment/topic attachment must fail cleanly.
  await expect(
    createTopLevelContact({
      actorUserId: adminId,
      orgId,
      payload: {
        email: "cross@example.net",
        segments: [{ id: otherOrgSeg.id }],
      },
    }),
  ).rejects.toMatchObject({ code: "SEGMENT_NOT_FOUND" });

  // Multi-segment & multi-topic creation validates all IDs cleanly in batches.
  const created = await createTopLevelContact({
    actorUserId: adminId,
    orgId,
    payload: {
      email: "Ada@Example.NET",
      first_name: "Ada",
      properties: { tier: "pro" },
      segments: [{ id: segA.id }, { id: segB.id }],
      topics: [
        { id: topicA.id, subscription: "opt_in" },
        { id: topicB.id, subscription: "opt_out" },
      ],
    },
  });
  expect(created.email).toBe("ada@example.net");
  expect(created.segments.map((s) => s.name)).toEqual(["Beta", "VIPs"]);
  expect(created.topics.map((t) => [t.name, t.subscription])).toEqual([
    ["Alerts", "opt_out"],
    ["Product News", "opt_in"],
  ]);

  // Updating contact email to an unsubscribed-suppressed address marks unsubscribedAt atomically.
  const suppressTime = new Date("2026-10-01T00:00:00.000Z");
  await local.db.insert(emailSuppressions).values({
    createdAt: suppressTime,
    email: "opted-out@example.net",
    orgId,
    reason: "unsubscribed",
    updatedAt: suppressTime,
  });
  const movedAt = new Date("2026-10-02T00:00:00.000Z");
  const moved = await updateTopLevelContact({
    actorUserId: adminId,
    contactId: created.id,
    now: movedAt,
    orgId,
    payload: { email: "opted-out@example.net", unsubscribed: false },
  });
  expect(moved.email).toBe("opted-out@example.net");
  expect(moved.unsubscribedAt?.toISOString()).toBe(movedAt.toISOString());

  // Segment & topic membership mutations work by email or UUID.
  const removedSeg = await removeContactFromSegment({
    actorUserId: adminId,
    contactId: "opted-out@example.net",
    orgId,
    segmentId: segB.id,
  });
  expect(removedSeg.segments.map((s) => s.id)).toEqual([segA.id]);

  const readded = await addContactToSegment({
    actorUserId: adminId,
    contactId: created.id,
    orgId,
    segmentId: segB.id,
  });
  expect(readded.segments).toHaveLength(2);

  const topicUpdated = await setContactTopic({
    actorUserId: adminId,
    contactId: created.id,
    orgId,
    payload: { subscription: "opt_in" },
    topicId: topicB.id,
  });
  expect(
    topicUpdated.topics.find((t) => t.id === topicB.id)?.subscription,
  ).toBe("opt_in");

  const bulkTopics = await updateContactTopics({
    actorUserId: adminId,
    contactId: created.id,
    orgId,
    payload: {
      topics: [
        { id: topicA.id, subscription: "opt_out" },
        { id: topicB.id, subscription: "opt_out" },
      ],
    },
  });
  expect(bulkTopics.topics.every((t) => t.subscription === "opt_out")).toBe(
    true,
  );

  const topicRemoved = await removeContactTopic({
    actorUserId: adminId,
    contactId: created.id,
    orgId,
    topicId: topicA.id,
  });
  expect(topicRemoved.topics.map((t) => t.id)).toEqual([topicB.id]);

  // Member role can read but cannot mutate; outsider is rejected with MEMBERSHIP_REQUIRED.
  const listed = await listTopLevelContacts({
    actorUserId: memberId,
    orgId,
    segmentId: segA.id,
  });
  expect(listed.map((c) => c.id)).toEqual([created.id]);
  expect((await getSegment({ actorUserId: memberId, orgId, segmentId: segA.id })).contactCount).toBe(1);
  expect((await getTopic({ actorUserId: memberId, orgId, topicId: topicA.id })).name).toBe("Product News");

  await expect(
    updateSegment({ actorUserId: memberId, orgId, payload: { name: "Renamed" }, segmentId: segA.id }),
  ).rejects.toBeInstanceOf(AuthorizationError);
  await expect(
    updateTopic({ actorUserId: memberId, orgId, payload: { name: "Renamed" }, topicId: topicA.id }),
  ).rejects.toBeInstanceOf(AuthorizationError);
  await expect(
    deleteSegment({ actorUserId: memberId, orgId, segmentId: segA.id }),
  ).rejects.toBeInstanceOf(AuthorizationError);
  await expect(
    deleteTopLevelContact({ actorUserId: outsiderId, contactId: created.id, orgId }),
  ).rejects.toMatchObject({ code: "MEMBERSHIP_REQUIRED" });

  await deleteTopLevelContact({ actorUserId: adminId, contactId: created.id, orgId });
  await expect(
    getTopLevelContact({ actorUserId: adminId, contactId: created.id, orgId }),
  ).rejects.toMatchObject({ code: "CONTACT_NOT_FOUND" });
});

test("email lookup deterministically prefers the top-level contact even with more than 10 audiences", async () => {
  const email = "shared@example.net";
  for (let index = 0; index < 12; index += 1) {
    const [audience] = await local.db
      .insert(audiences)
      .values({ name: `Audience ${index}`, orgId })
      .returning();
    await local.db.insert(contacts).values({
      audienceId: audience!.id,
      createdAt: new Date(1_700_000_000_000 + index * 1000),
      email,
      orgId,
      updatedAt: new Date(1_700_000_000_000 + index * 1000),
    });
  }
  const topLevel = await createTopLevelContact({
    actorUserId: adminId,
    now: new Date(1_800_000_000_000),
    orgId,
    payload: { email, first_name: "TopLevel" },
  });

  const resolved = await getTopLevelContact({
    actorUserId: adminId,
    contactId: email,
    orgId,
  });
  expect(resolved.id).toBe(topLevel.id);
  expect(resolved.audienceId).toBeNull();
  expect(resolved.firstName).toBe("TopLevel");
});

test("contact imports read opt-outs strictly and never guess that someone is subscribed", async () => {
  const run = (rows: string[]) =>
    createContactImport({
      actorUserId: adminId,
      orgId,
      payload: { csv: ["email,unsubscribed", ...rows].join("\n") },
    });
  await run(["yes@example.net,TRUE", "t@example.net,t", "no@example.net,false", "blank@example.net,"]);
  const stored = await local.db
    .select({ at: contacts.unsubscribedAt, email: contacts.email })
    .from(contacts)
    .where(eq(contacts.orgId, orgId));
  expect(
    Object.fromEntries(stored.map((contact) => [contact.email, contact.at !== null])),
  ).toMatchObject({
    "blank@example.net": false,
    "no@example.net": false,
    "t@example.net": true,
    "yes@example.net": true,
  });

  for (const value of ["unsubscribed", "opted out", "2026-05-01T00:00:00Z", "x"]) {
    await expect(run(["", `someone@example.net,${value}`])).rejects.toMatchObject({
      issues: [{ field: "csv.rows.3.unsubscribed", message: "Must be true, false, or blank." }],
    });
  }
});

test("malformed CSV in contact imports throws SegmentError VALIDATION_ERROR and returns HTTP 422", async () => {
  const error = await rejection(
    createContactImport({
      actorUserId: adminId,
      orgId,
      payload: { csv: 'email,first_name\n"unterminated,Ada\n' },
    }),
  );
  expect(error instanceof SegmentError && error.code === "VALIDATION_ERROR").toBe(true);
  const [failedImport] = await local.db.select().from(contactImports);
  expect(failedImport?.status).toBe("failed");
  expect(failedImport?.error).toBe("Correct the CSV rows and try again.");
  const fetched = await getContactImport({
    actorUserId: adminId,
    importId: failedImport!.id,
    orgId,
  });
  expect(fetched.error).toBe("Correct the CSV rows and try again.");

  const response = await handleCreateContactImportRequest(
    new Request("https://paperboy.test/api/v1/contacts/imports", {
      body: JSON.stringify({ csv: 'email\n"unterminated' }),
      headers: {
        Authorization: "Bearer valid",
        "Content-Type": "application/json",
      },
      method: "POST",
    }),
    {
      authenticate: async () => ({
        actorUserId: adminId,
        apiKeyId: crypto.randomUUID(),
        environment: "live",
        orgId,
        scopes: null,
      }),
      services: segmentApiServices,
    },
  );
  expect(response.status).toBe(422);
  const body = (await response.json()) as { error: { code: string } };
  expect(body.error.code).toBe("validation_error");
});

test("contact imports scale past D1's 100-parameter limit and updateContactTopics rejects extra keys and oversized arrays", async () => {
  const seg = await createSegment({
    actorUserId: adminId,
    orgId,
    payload: { name: "Bulk Import" },
  });
  const topic = await createTopic({
    actorUserId: adminId,
    orgId,
    payload: { default_subscription: "opt_in", name: "Bulk Digest" },
  });

  const csvRows = [
    "email,first_name",
    ...Array.from({ length: 115 }, (_, index) => `bulk${index}@example.net,Reader ${index}`),
  ].join("\n");

  const imported = await createContactImport({
    actorUserId: adminId,
    orgId,
    payload: {
      csv: csvRows,
      segments: [{ id: seg.id }],
      topics: [{ id: topic.id, subscription: "opt_in" }],
    },
  });
  expect(imported.status).toBe("completed");
  expect(imported.createdRows).toBe(115);
  expect(imported.totalRows).toBe(115);

  const fetchedSegment = await getSegment({
    actorUserId: adminId,
    orgId,
    segmentId: seg.id,
  });
  expect(fetchedSegment.contactCount).toBe(115);

  const sampleContact = await getTopLevelContact({
    actorUserId: adminId,
    contactId: "bulk0@example.net",
    orgId,
  });
  expect(sampleContact.topics).toEqual([
    { id: topic.id, name: "Bulk Digest", subscription: "opt_in" },
  ]);

  await expect(
    updateContactTopics({
      actorUserId: adminId,
      contactId: sampleContact.id,
      orgId,
      payload: {
        topics: [{ extra: true, id: topic.id, subscription: "opt_out" }],
      },
    }),
  ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });

  await expect(
    updateContactTopics({
      actorUserId: adminId,
      contactId: sampleContact.id,
      orgId,
      payload: {
        topics: Array.from({ length: 201 }, () => ({
          id: topic.id,
          subscription: "opt_out",
        })),
      },
    }),
  ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
});

test("duplicate CSV rows preserve opt-out and updateTopLevelContact honors suppressions without email changes", async () => {
  const imported = await createContactImport({
    actorUserId: adminId,
    orgId,
    payload: {
      csv: [
        "email,first_name,unsubscribed",
        "optout-dup@example.net,First,true",
        "optout-dup@example.net,Second,false",
      ].join("\n"),
    },
  });
  expect(imported.status).toBe("completed");
  expect(imported.createdRows).toBe(1);
  const importedContact = await getTopLevelContact({
    actorUserId: adminId,
    contactId: "optout-dup@example.net",
    orgId,
  });
  expect(importedContact.unsubscribedAt).not.toBeNull();

  // Without a suppression row, toggling unsubscribed: false clears unsubscribedAt.
  const resubscribed = await updateTopLevelContact({
    actorUserId: adminId,
    contactId: importedContact.id,
    orgId,
    payload: { unsubscribed: false },
  });
  expect(resubscribed.unsubscribedAt).toBeNull();

  // With an unsubscribed suppression row, toggling unsubscribed: false without
  // changing email must NOT clear unsubscribedAt.
  const suppressAt = new Date("2026-10-05T00:00:00.000Z");
  await local.db.insert(emailSuppressions).values({
    createdAt: suppressAt,
    email: "optout-dup@example.net",
    orgId,
    reason: "unsubscribed",
    updatedAt: suppressAt,
  });
  const updateAt = new Date("2026-10-06T00:00:00.000Z");
  const guarded = await updateTopLevelContact({
    actorUserId: adminId,
    contactId: importedContact.id,
    now: updateAt,
    orgId,
    payload: { unsubscribed: false },
  });
  expect(guarded.unsubscribedAt?.toISOString()).toBe(updateAt.toISOString());
});

test("contact property, top-level contact, and membership removals fail closed on concurrent actor demotion", async () => {
  const seg = await createSegment({ actorUserId: adminId, orgId, payload: { name: "Guarded Seg" } });
  const topic = await createTopic({
    actorUserId: adminId,
    orgId,
    payload: { default_subscription: "opt_in", name: "Guarded Topic" },
  });
  const prop = await createContactProperty({
    actorUserId: adminId,
    orgId,
    payload: { fallback_value: "free", key: "plan_tier", type: "string" },
  });
  const contact = await createTopLevelContact({
    actorUserId: adminId,
    orgId,
    payload: {
      email: "guarded@example.net",
      first_name: "Original",
      segments: [{ id: seg.id }],
      topics: [{ id: topic.id, subscription: "opt_in" }],
    },
  });

  // Imported 200-char truncated names trim trailing spaces cleanly.
  await createContactImport({
    actorUserId: adminId,
    orgId,
    payload: {
      csv: `email,first_name\ntrimmed@example.net,${"a".repeat(199)} bbb\n`,
    },
  });
  const trimmedContact = await getTopLevelContact({
    actorUserId: adminId,
    contactId: "trimmed@example.net",
    orgId,
  });
  expect(trimmedContact.firstName).toBe("a".repeat(199));

  const restoreAdmin = async () => {
    await local.db
      .update(orgMembers)
      .set({ role: "admin" })
      .where(and(eq(orgMembers.orgId, orgId), eq(orgMembers.userId, adminId)));
  };
  const demoteAdmin = async () => {
    await local.db
      .update(orgMembers)
      .set({ role: "member" })
      .where(and(eq(orgMembers.orgId, orgId), eq(orgMembers.userId, adminId)));
  };

  for (const run of [
    () =>
      updateContactProperty({
        actorUserId: adminId,
        orgId,
        payload: { fallback_value: "hacked" },
        propertyId: prop.id,
      }),
    () =>
      updateTopLevelContact({
        actorUserId: adminId,
        contactId: contact.id,
        orgId,
        payload: { first_name: "Mutated" },
      }),
    () =>
      removeContactFromSegment({
        actorUserId: adminId,
        contactId: contact.id,
        orgId,
        segmentId: seg.id,
      }),
    () =>
      removeContactTopic({
        actorUserId: adminId,
        contactId: contact.id,
        orgId,
        topicId: topic.id,
      }),
    () =>
      deleteTopLevelContact({
        actorUserId: adminId,
        contactId: contact.email,
        orgId,
      }),
  ]) {
    await restoreAdmin();
    const race = interleaveBeforeNextBatch(local, demoteAdmin);
    try {
      await expect(run()).rejects.toBeInstanceOf(AuthorizationError);
      expect(race.fired()).toBe(true);
    } finally {
      race.restore();
    }
  }

  await restoreAdmin();
  const [unchangedProp] = await local.db
    .select({ fallbackValue: contactProperties.fallbackValue })
    .from(contactProperties)
    .where(eq(contactProperties.id, prop.id));
  expect(unchangedProp?.fallbackValue).toBe("free");

  const unchangedContact = await getTopLevelContact({
    actorUserId: adminId,
    contactId: contact.id,
    orgId,
  });
  expect(unchangedContact.firstName).toBe("Original");
  expect(unchangedContact.segments.map((s) => s.id)).toEqual([seg.id]);
  expect(unchangedContact.topics.map((t) => t.id)).toEqual([topic.id]);

  // Also test concurrent actor demotion on creates, attachments, and contact imports.
  const seg2 = await createSegment({ actorUserId: adminId, orgId, payload: { name: "Race Seg 2" } });
  const topic2 = await createTopic({
    actorUserId: adminId,
    orgId,
    payload: { default_subscription: "opt_in", name: "Race Topic 2" },
  });

  for (const run of [
    () =>
      createTopLevelContact({
        actorUserId: adminId,
        orgId,
        payload: {
          email: "raced-new@example.net",
          segments: [{ id: seg2.id }],
          topics: [{ id: topic2.id, subscription: "opt_in" }],
        },
      }),
    () =>
      addContactToSegment({
        actorUserId: adminId,
        contactId: contact.id,
        orgId,
        segmentId: seg2.id,
      }),
    () =>
      setContactTopic({
        actorUserId: adminId,
        contactId: contact.id,
        orgId,
        payload: { subscription: "opt_out" },
        topicId: topic2.id,
      }),
    () =>
      updateContactTopics({
        actorUserId: adminId,
        contactId: contact.id,
        orgId,
        payload: { topics: [{ id: topic2.id, subscription: "opt_out" }] },
      }),
    () =>
      createContactImport({
        actorUserId: adminId,
        orgId,
        payload: {
          csv: "email,first_name\nguarded@example.net,Mutated\nraced-import@example.net,New\n",
          segments: [{ id: seg2.id }],
        },
      }),
  ]) {
    await restoreAdmin();
    const race = interleaveBeforeNextBatch(local, demoteAdmin);
    try {
      await expect(run()).rejects.toBeInstanceOf(AuthorizationError);
      expect(race.fired()).toBe(true);
    } finally {
      race.restore();
    }
  }

  // Also verify demotion mid-import (before the completion batch) commits zero contacts
  // and marks the in-progress import record failed.
  await restoreAdmin();
  let mutatingBatches = 0;
  const originalBatch = local.db.batch.bind(local.db);
  (local.db as unknown as { batch: typeof local.db.batch }).batch = (async (
    statements: Parameters<typeof local.db.batch>[0],
  ) => {
    const isMutating = statements.some((statement) => {
      const query = statement as { toSQL?: () => { sql: string } };
      return typeof query.toSQL !== "function" || !/^\s*select\b/i.test(query.toSQL().sql);
    });
    if (isMutating) {
      mutatingBatches += 1;
      if (mutatingBatches === 2) {
        await demoteAdmin();
      }
    }
    return originalBatch(statements);
  }) as unknown as typeof local.db.batch;
  try {
    await expect(
      createContactImport({
        actorUserId: adminId,
        orgId,
        payload: {
          csv: "email,first_name\nguarded@example.net,Mutated2\nraced-mid-import@example.net,New2\n",
          segments: [{ id: seg2.id }],
        },
      }),
    ).rejects.toBeInstanceOf(AuthorizationError);
    expect(mutatingBatches).toBe(2);
  } finally {
    (local.db as unknown as { batch: typeof local.db.batch }).batch = originalBatch;
  }

  // Demoted member also cannot create segments, topics, or contact properties.
  await demoteAdmin();
  await expect(
    createSegment({ actorUserId: adminId, orgId, payload: { name: "Denied Seg" } }),
  ).rejects.toBeInstanceOf(AuthorizationError);
  await expect(
    createTopic({
      actorUserId: adminId,
      orgId,
      payload: { default_subscription: "opt_in", name: "Denied Topic" },
    }),
  ).rejects.toBeInstanceOf(AuthorizationError);
  await expect(
    createContactProperty({
      actorUserId: adminId,
      orgId,
      payload: { key: "denied_prop", type: "string" },
    }),
  ).rejects.toBeInstanceOf(AuthorizationError);

  await restoreAdmin();
  const stillUnchanged = await getTopLevelContact({
    actorUserId: adminId,
    contactId: contact.id,
    orgId,
  });
  expect(stillUnchanged.firstName).toBe("Original");
  expect(stillUnchanged.segments.map((s) => s.id)).toEqual([seg.id]);
  expect(stillUnchanged.topics.map((t) => t.id)).toEqual([topic.id]);
  const orgContacts = await local.db
    .select({ email: contacts.email })
    .from(contacts)
    .where(eq(contacts.orgId, orgId));
  expect(orgContacts.map((c) => c.email).sort()).toEqual([
    "guarded@example.net",
    "trimmed@example.net",
  ]);
});

test("createContactImport bulk-updates >100 existing contacts in constant statements while preserving unmapped columns", async () => {
  const initialCsv = [
    "email,first_name,last_name",
    ...Array.from({ length: 110 }, (_, i) => `segbulk-${i}@example.net,Old${i},KeepLast${i}`),
  ].join("\n");
  await createContactImport({
    actorUserId: adminId,
    now: new Date("2026-10-01T00:00:00.000Z"),
    orgId,
    payload: { csv: initialCsv },
  });

  // Second import maps only email + first_name + unsubscribed; last_name must stay untouched.
  const updateCsv = [
    "email,first_name,unsubscribed",
    ...Array.from({ length: 110 }, (_, i) =>
      `segbulk-${i}@example.net,New${i},${i === 0 ? "true" : "false"}`,
    ),
  ].join("\n");

  const batchStatementCounts: number[] = [];
  const originalBatch = local.db.batch.bind(local.db);
  (local.db as unknown as { batch: typeof local.db.batch }).batch = (async (
    statements: Parameters<typeof local.db.batch>[0],
  ) => {
    batchStatementCounts.push(statements.length);
    return originalBatch(statements);
  }) as unknown as typeof local.db.batch;

  try {
    const updatedImport = await createContactImport({
      actorUserId: adminId,
      now: new Date("2026-10-02T00:00:00.000Z"),
      orgId,
      payload: { csv: updateCsv, on_conflict: "upsert" },
    });
    expect(updatedImport.status).toBe("completed");
    expect(updatedImport.updatedRows).toBe(110);
    // Write batch must use chunked bulk UPDATE, not 110 individual statements.
    expect(Math.max(...batchStatementCounts)).toBeLessThanOrEqual(10);
  } finally {
    (local.db as unknown as { batch: typeof local.db.batch }).batch = originalBatch;
  }

  const first = await getTopLevelContact({
    actorUserId: adminId,
    contactId: "segbulk-0@example.net",
    orgId,
  });
  expect(first.firstName).toBe("New0");
  expect(first.lastName).toBe("KeepLast0");
  expect(first.unsubscribedAt?.toISOString()).toBe("2026-10-02T00:00:00.000Z");

  const last = await getTopLevelContact({
    actorUserId: adminId,
    contactId: "segbulk-109@example.net",
    orgId,
  });
  expect(last.firstName).toBe("New109");
  expect(last.lastName).toBe("KeepLast109");
  expect(last.unsubscribedAt).toBeNull();

  await expect(
    createContactImport({
      actorUserId: adminId,
      now: new Date("invalid"),
      orgId,
      payload: { csv: "email\nx@example.net\n" },
    }),
  ).rejects.toBeInstanceOf(RangeError);
});

test("an opted-out person who gets a new address is not mailed at the old one", async () => {
  const actor = { actorUserId: adminId, orgId };
  const audience = await createAudience({ ...actor, payload: { name: "News" } });
  const people = ["ann", "bob", "cat", "dan"];
  await importContacts({
    ...actor,
    audienceId: audience.id,
    csv: ["email", ...people.map((name) => `${name}@example.net`)].join("\n"),
  });
  const active = async () =>
    (await getActiveAudienceContacts({ audienceId: audience.id, orgId })).map(({ email }) => email).toSorted();
  for (const [name, unsubscribed] of [["ann", true], ["bob", false], ["cat", false], ["dan", true]] as const) {
    await createTopLevelContact({ ...actor, payload: { email: `${name}@example.net`, unsubscribed } });
  }
  expect(await active()).toEqual(["bob@example.net", "cat@example.net"]);

  const move = (name: string, more: object) =>
    updateTopLevelContact({
      ...actor,
      contactId: `${name}@example.net`,
      payload: { email: `${name}.new@example.net`, ...more },
    });
  await move("ann", {});
  await move("bob", {});
  await move("cat", { unsubscribed: true });
  // Said to want mail again, so nothing is kept back.
  await move("dan", { unsubscribed: false });
  expect(await active()).toEqual(["bob@example.net", "dan@example.net"]);
});

test("a list never gives fewer contacts than asked for without saying so", async () => {
  const actor = { actorUserId: adminId, orgId };
  await createTopLevelContact({ ...actor, payload: { email: "ann@example.net" } });
  const list = (query: string) =>
    handleListContactsRequest(new Request(`http://paperboy.test/api/v1/contacts${query}`), {
      authenticate: async () => ({ ...actor, apiKeyId: "key", environment: "live", scopes: null }),
      services: segmentApiServices,
    } as never);
  for (const query of ["", "?limit=1", "?limit=100"]) expect((await list(query)).status).toBe(200);
  for (const query of ["?limit=101", "?limit=0", "?limit=-1", "?limit=1e2", "?limit=many"]) {
    const response = await list(query);
    expect(response.status).toBe(422);
    expect(JSON.stringify(await response.json())).toContain("from 1 to 100");
  }
});
