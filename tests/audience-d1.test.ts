import { afterEach, beforeEach, expect, test } from "bun:test";
import { and, eq } from "drizzle-orm";
import type { LocalDatabase } from "../src/db/local";
import {
  apiKeys,
  audiences,
  broadcastRecipients,
  broadcasts,
  contacts,
  emailSuppressions,
  emailTemplates,
  messages,
  orgMembers,
} from "../src/db/schema";
import { generateApiKey } from "../src/lib/api-key-crypto";
import { AudienceError } from "../src/lib/audience-core";
import {
  createAudience,
  createContact,
  deleteAudience,
  deleteUnsubscribedContacts,
  getAudience,
  importContacts,
  listAudiences,
  listContactPage,
  listContacts,
  updateContact,
} from "../src/lib/audiences";
import { AuthorizationError } from "../src/lib/authorization";
import {
  createBroadcast,
  getBroadcast,
  listBroadcasts,
  processNextScheduledBroadcast,
  updateScheduledBroadcast,
} from "../src/lib/broadcasts";
import { EmailError } from "../src/lib/email-core";
import { prepareCloudflareEmailMessage } from "../src/lib/email-delivery";
import { createSuppression } from "../src/lib/suppressions";
import { unsubscribe, UnsubscribeError } from "../src/lib/unsubscribe";
import { createUnsubscribeToken, createUnsubscribeUrl } from "../src/lib/unsubscribe-core";
import {
  installD1TestDatabase,
  interleaveBeforeNextBatch,
  leaseHonouringQueue,
  rejection,
  seedOrgUsers,
} from "./d1-test-helpers";

let local: LocalDatabase;

beforeEach(() => {
  local = installD1TestDatabase();
});
afterEach(() => local.close());

const isAudienceError = (error: unknown, code: string) =>
  error instanceof AudienceError && error.code === code;

test("audiences unsubscribe atomically before SMTP or Cloudflare queueing", async () => {
  const { db } = local;
  const firstOrgId = crypto.randomUUID();
  const secondOrgId = crypto.randomUUID();
  const adminId = `audience-admin-${crypto.randomUUID()}`;
  const agencyId = `audience-agency-${crypto.randomUUID()}`;
  const memberId = `audience-member-${crypto.randomUUID()}`;
  const apiKeyId = crypto.randomUUID();
  const generatedKey = generateApiKey("test");
  const signingKey = Buffer.alloc(32, 23);
  const fixedNow = new Date("2026-08-24T09:10:11.123Z");
  const principal = {
    actorUserId: adminId,
    apiKeyId,
    environment: "test" as const,
    orgId: firstOrgId,
    scopes: null,
  };
  await seedOrgUsers(local, {
    members: [
      { orgId: firstOrgId, role: "admin", userId: adminId },
      { orgId: secondOrgId, role: "admin", userId: adminId },
      { orgId: firstOrgId, role: "agency", userId: agencyId },
      { orgId: firstOrgId, role: "member", userId: memberId },
    ],
    orgs: [firstOrgId, secondOrgId],
  });
  await db.insert(apiKeys).values({
    createdByUserId: adminId,
    environment: "test",
    id: apiKeyId,
    keyHash: generatedKey.keyHash,
    keyId: generatedKey.keyId,
    name: "Audience integration",
    orgId: firstOrgId,
  });
  const unsubscribeUrl = (contactId: string, email: string) =>
    createUnsubscribeUrl({
      baseUrl: "https://paperboy.example",
      contactId,
      email,
      key: signingKey,
      orgId: firstOrgId,
    });

  const weekly = await createAudience({
    actorUserId: adminId,
    now: fixedNow,
    orgId: firstOrgId,
    payload: { name: "Weekly readers" },
  });
  const product = await createAudience({
    actorUserId: adminId,
    now: fixedNow,
    orgId: firstOrgId,
    payload: { name: "Product readers" },
  });
  const otherTenant = await createAudience({
    actorUserId: adminId,
    now: fixedNow,
    orgId: secondOrgId,
    payload: { name: "Weekly readers" },
  });
  expect(otherTenant.name).toBe(weekly.name);
  expect(
    isAudienceError(
      await rejection(
        createAudience({ actorUserId: adminId, orgId: firstOrgId, payload: { name: "weekly READERS" } }),
      ),
      "AUDIENCE_EXISTS",
    ),
  ).toBe(true);

  const reader = await createContact({
    actorUserId: adminId,
    audienceId: weekly.id,
    now: fixedNow,
    orgId: firstOrgId,
    payload: { email: "Reader@Example.NET", name: "Ada" },
  });
  const duplicateAudienceContact = await createContact({
    actorUserId: adminId,
    audienceId: product.id,
    now: fixedNow,
    orgId: firstOrgId,
    payload: { email: reader.email, name: "Ada duplicate" },
  });
  expect(
    isAudienceError(
      await rejection(
        createContact({
          actorUserId: adminId,
          audienceId: otherTenant.id,
          orgId: firstOrgId,
          payload: { email: "cross@example.net" },
        }),
      ),
      "AUDIENCE_NOT_FOUND",
    ),
  ).toBe(true);
  expect(
    isAudienceError(
      await rejection(
        createContact({
          actorUserId: adminId,
          audienceId: weekly.id,
          orgId: firstOrgId,
          payload: { email: reader.email },
        }),
      ),
      "CONTACT_EXISTS",
    ),
  ).toBe(true);
  const imported = await importContacts({
    actorUserId: adminId,
    audienceId: weekly.id,
    csv: "email,name\nreader@example.net,Ada Lovelace\nactive@example.net,Grace\nactive@example.net,Grace Hopper\n",
    now: new Date("2026-08-24T09:11:00.000Z"),
    orgId: firstOrgId,
  });
  expect(imported).toEqual({
    created: 1,
    importedAt: new Date("2026-08-24T09:11:00.000Z"),
    inputRows: 3,
    unchanged: 0,
    uniqueRows: 2,
    updated: 1,
  });
  const replay = await importContacts({
    actorUserId: adminId,
    audienceId: weekly.id,
    csv: "email,name\nreader@example.net,Ada Lovelace\nactive@example.net,Grace Hopper\n",
    orgId: firstOrgId,
  });
  expect(replay.created).toBe(0);
  expect(replay.updated).toBe(0);
  expect(replay.unchanged).toBe(2);
  expect(
    (await getAudience({ actorUserId: memberId, audienceId: weekly.id, orgId: firstOrgId })).contactCount,
  ).toBe(2);
  expect(await listAudiences({ actorUserId: memberId, orgId: firstOrgId })).toHaveLength(2);
  const agencyAudience = await createAudience({
    actorUserId: agencyId,
    now: fixedNow,
    orgId: firstOrgId,
    payload: { name: "Agency campaign" },
  });
  await expect(
    deleteAudience({ actorUserId: agencyId, audienceId: agencyAudience.id, orgId: firstOrgId }),
  ).rejects.toBeInstanceOf(AuthorizationError);
  const uncapped = await createAudience({
    actorUserId: adminId,
    orgId: firstOrgId,
    payload: { name: "Uncapped readers" },
  });
  const uncappedRows = Array.from({ length: 125 }, (_, index) => `reader-${index}@uncapped.example`);
  const uncappedImport = await importContacts({
    actorUserId: adminId,
    audienceId: uncapped.id,
    csv: `email\n${uncappedRows.join("\n")}`,
    orgId: firstOrgId,
  });
  expect(uncappedImport.created).toBe(125);
  expect(
    (await getAudience({ actorUserId: adminId, audienceId: uncapped.id, orgId: firstOrgId })).contactCount,
  ).toBe(125);
  expect(
    isAudienceError(
      await rejection(getAudience({ actorUserId: adminId, audienceId: weekly.id, orgId: secondOrgId })),
      "AUDIENCE_NOT_FOUND",
    ),
  ).toBe(true);

  const token = createUnsubscribeToken({
    contactId: reader.id,
    email: reader.email,
    key: signingKey,
    orgId: firstOrgId,
  });
  const signatureCharacter = token.at(-1);
  await expect(
    unsubscribe({
      key: signingKey,
      token: `${token.slice(0, -1)}${signatureCharacter === "A" ? "B" : "A"}`,
    }),
  ).rejects.toBeInstanceOf(UnsubscribeError);
  const readerRow = (await listContacts({ actorUserId: adminId, audienceId: weekly.id, orgId: firstOrgId }))
    .find((contact) => contact.id === reader.id);
  expect(readerRow!.unsubscribedAt).toBeNull();

  const unsubscribed = await unsubscribe({ key: signingKey, now: fixedNow, token });
  expect(unsubscribed).toEqual({ replayed: false, unsubscribedAt: fixedNow });
  const repeated = await unsubscribe({
    key: signingKey,
    now: new Date("2026-08-24T10:00:00.000Z"),
    token,
  });
  expect(repeated.replayed).toBe(true);
  expect(repeated.unsubscribedAt.toISOString()).toBe(fixedNow.toISOString());
  const storedContacts = await db
    .select({ id: contacts.id, unsubscribedAt: contacts.unsubscribedAt })
    .from(contacts)
    .where(eq(contacts.email, reader.email));
  expect(storedContacts.map((row) => row.id).sort()).toEqual(
    [reader.id, duplicateAudienceContact.id].sort(),
  );
  expect(
    storedContacts.every((row) => row.unsubscribedAt?.toISOString() === fixedNow.toISOString()),
  ).toBe(true);
  const suppressionFor = async (email: string) =>
    (
      await db
        .select({ reason: emailSuppressions.reason })
        .from(emailSuppressions)
        .where(and(eq(emailSuppressions.orgId, firstOrgId), eq(emailSuppressions.email, email)))
    )[0];
  expect((await suppressionFor(reader.email))!.reason).toBe("unsubscribed");
  const bulkDeleted = await deleteUnsubscribedContacts({
    actorUserId: adminId,
    audienceId: weekly.id,
    orgId: firstOrgId,
  });
  expect(bulkDeleted).toEqual({ deleted: 1 });
  expect(
    (await listContacts({ actorUserId: adminId, audienceId: weekly.id, orgId: firstOrgId })).map(
      (contact) => contact.email,
    ),
  ).toEqual(["active@example.net"]);
  expect(
    (await listContacts({ actorUserId: adminId, audienceId: product.id, orgId: firstOrgId }))[0]!
      .unsubscribedAt?.toISOString(),
  ).toBe(fixedNow.toISOString());
  expect((await suppressionFor(reader.email))!.reason).toBe("unsubscribed");

  // A contact re-added after unsubscribing inherits the suppression.
  const readded = await createContact({
    actorUserId: adminId,
    audienceId: uncapped.id,
    now: fixedNow,
    orgId: firstOrgId,
    payload: { email: reader.email },
  });
  expect(readded.unsubscribedAt?.toISOString()).toBe(fixedNow.toISOString());

  await createContact({
    actorUserId: adminId,
    audienceId: weekly.id,
    now: fixedNow,
    orgId: firstOrgId,
    payload: { email: "opted-out@example.net", name: "Opted out" },
  });
  await createSuppression({
    actorUserId: adminId,
    now: fixedNow,
    orgId: firstOrgId,
    payload: { email: "opted-out@example.net", reason: "unsubscribed" },
  });

  {
    const { queueEmail } = await import("../src/lib/messages");
    const error = await rejection(
      queueEmail({
        payload: {
          from: "sender@example.com",
          subject: "Must stop before Cloudflare or SMTP",
          text: "No provider queue row may be inserted.",
          to: reader.email,
        },
        principal,
      }),
    );
    expect(
      error instanceof EmailError &&
        error.code === "RECIPIENT_SUPPRESSED" &&
        error.issues[0]!.message.includes("unsubscribed"),
    ).toBe(true);
  }
  expect(await db.select().from(messages).where(eq(messages.orgId, firstOrgId))).toHaveLength(0);

  const templateId = crypto.randomUUID();
  await db.insert(emailTemplates).values({
    id: templateId,
    name: "Audience welcome",
    orgId: firstOrgId,
    publishedAt: fixedNow,
    publishedVersion: 1,
    requiredVariables: ["name"],
    status: "published",
    subject: "Hello {{name}}",
    textBody: "Welcome {{name}}",
  });
  const queue = leaseHonouringQueue(local);
  const broadcast = await createBroadcast(
    {
      payload: {
        audience_id: weekly.id,
        from: "news@example.com",
        name: "Weekly issue",
        template_id: templateId,
      },
      principal,
    },
    { now: () => fixedNow, queue, unsubscribeUrl },
  );
  expect(broadcast.sourceAudienceId).toBe(weekly.id);
  expect(broadcast.progress.total).toBe(1);
  expect(broadcast.progress.queued).toBe(1);
  expect(queue.calls).toHaveLength(1);
  const sent = queue.calls[0]!.payload as {
    from: string;
    html?: string;
    subject: string;
    text?: string;
    to: string[];
  };
  expect(sent.to).toEqual(["active@example.net"]);
  expect(sent.text).toMatch(/Welcome Grace Hopper/);
  expect(sent.text).toMatch(/https:\/\/paperboy\.example\/unsubscribe\?token=/);
  const cloudflare = prepareCloudflareEmailMessage({
    attachments: [],
    from: sent.from,
    html: sent.html ?? null,
    subject: sent.subject,
    text: sent.text ?? null,
    to: sent.to,
  });
  expect(cloudflare.text).toMatch(/Unsubscribe:/);
  expect("date" in cloudflare).toBe(false);
  expect("dkim" in cloudflare).toBe(false);
  const [snapshot] = await db
    .select({ contactId: broadcastRecipients.contactId, data: broadcastRecipients.data })
    .from(broadcastRecipients)
    .where(eq(broadcastRecipients.broadcastId, broadcast.id));
  expect(snapshot!.contactId).not.toBeNull();
  expect(snapshot!.data.name).toBe("Grace Hopper");
  expect(String(snapshot!.data.unsubscribe_url)).toMatch(
    /^https:\/\/paperboy\.example\/unsubscribe\?token=/,
  );

  const scheduledFor = new Date(fixedNow.getTime() + 60_000);
  const scheduled = await createBroadcast(
    {
      payload: {
        audience_id: weekly.id,
        from: "news@example.com",
        name: "Scheduled issue",
        scheduled_for: scheduledFor.toISOString(),
        template_id: templateId,
      },
      principal,
    },
    { now: () => fixedNow, queue, unsubscribeUrl },
  );
  expect(scheduled.status).toBe("scheduled");
  expect(scheduled.scheduledFor?.toISOString()).toBe(scheduledFor.toISOString());
  expect(scheduled.progress.pending).toBe(1);

  expect(
    await processNextScheduledBroadcast({
      now: () => new Date(scheduledFor.getTime() + 1_000),
      queue,
    }),
  ).toBe(true);
  const completedScheduled = await getBroadcast({
    actorUserId: adminId,
    broadcastId: scheduled.id,
    orgId: firstOrgId,
  });
  expect(completedScheduled.status).toBe("completed");
  expect(completedScheduled.progress.queued).toBe(1);

  const unrestrictedSchedule = new Date("2028-01-15T04:00:00.000Z");
  const unrestricted = await createBroadcast(
    {
      payload: {
        audience_id: weekly.id,
        from: "news@example.com",
        name: "Unrestricted scheduled issue",
        scheduled_for: unrestrictedSchedule.toISOString(),
        template_id: templateId,
      },
      principal,
    },
    { now: () => fixedNow, unsubscribeUrl },
  );
  expect(unrestricted.progress.total).toBe(1);
  const movedSchedule = new Date("2029-02-20T03:30:00.000Z");
  const updatedUnrestricted = await updateScheduledBroadcast(
    {
      actorUserId: adminId,
      broadcastId: unrestricted.id,
      orgId: firstOrgId,
      payload: {
        audience_id: uncapped.id,
        html: "<p>Updated letter body</p>",
        name: "All readers",
        scheduled_for: movedSchedule.toISOString(),
        subject: "All readers update",
      },
    },
    { now: () => new Date(fixedNow.getTime() + 1), unsubscribeUrl },
  );
  expect(updatedUnrestricted.name).toBe("All readers");
  // 125 imported plus the re-added contact, which is unsubscribed and excluded.
  expect(updatedUnrestricted.progress.total).toBe(125);
  expect(updatedUnrestricted.progress.pending).toBe(125);
  expect(updatedUnrestricted.scheduledFor?.toISOString()).toBe(movedSchedule.toISOString());
  expect(updatedUnrestricted.sourceAudienceId).toBe(uncapped.id);
  expect(updatedUnrestricted.templateSubject).toBe("All readers update");
  expect(updatedUnrestricted.templateHtml ?? "").toMatch(/Updated letter body/);

  const listProof = Array.from({ length: 55 }, (_, index) => ({
    createdByUserId: adminId,
    environment: "test" as const,
    from: "news@example.com",
    name: `List proof ${index}`,
    orgId: firstOrgId,
    sourceTemplateId: templateId,
    templateName: "Audience welcome",
    templateRequiredVariables: [],
    templateSubject: "List proof",
    templateText: "List proof",
  }));
  for (let offset = 0; offset < listProof.length; offset += 8) {
    await db.insert(broadcasts).values(listProof.slice(offset, offset + 8));
  }
  expect(await listBroadcasts({ actorUserId: adminId, orgId: firstOrgId })).toHaveLength(58);
});

test("audience and contact search filters in the database without rescoping audience counts", async () => {
  const orgId = crypto.randomUUID();
  const adminId = `audience-search-admin-${crypto.randomUUID()}`;
  const now = new Date("2026-08-31T02:03:04.000Z");
  const emails = (rows: { email: string }[]) => rows.map((row) => row.email).sort();
  await seedOrgUsers(local, { members: [{ orgId, role: "admin", userId: adminId }], orgs: [orgId] });

  const weekly = await createAudience({ actorUserId: adminId, now, orgId, payload: { name: "Weekly readers" } });
  await createAudience({ actorUserId: adminId, now, orgId, payload: { name: "Weekly archive" } });
  await createAudience({ actorUserId: adminId, now, orgId, payload: { name: "Product digest" } });

  const seed = [
    { email: "ada@example.net", name: "Ada Lovelace" },
    { email: "grace@example.net", name: "Grace Hopper" },
    { email: "a_b@example.net", name: "Literal underscore" },
    { email: "axb@example.net", name: "Wildcard bait" },
    { email: "gone@example.net", name: "Gone Away" },
    { email: "left@example.net", name: "Left Early" },
  ];
  for (const payload of seed) {
    await createContact({ actorUserId: adminId, audienceId: weekly.id, now, orgId, payload });
  }
  await local.db.update(contacts).set({ unsubscribedAt: now }).where(eq(contacts.email, "gone@example.net"));
  await local.db.update(contacts).set({ unsubscribedAt: now }).where(eq(contacts.email, "left@example.net"));

  const principal = { actorUserId: adminId, audienceId: weekly.id, orgId };
  const contactsMatching = (search: string | null) => listContacts({ ...principal, search });

  // Matches email and name, case-insensitively, and nothing else.
  expect(emails(await contactsMatching("ada"))).toEqual(["ada@example.net"]);
  expect(emails(await contactsMatching("ADA"))).toEqual(["ada@example.net"]);
  expect(emails(await contactsMatching("Hopper"))).toEqual(["grace@example.net"]);
  expect(emails(await contactsMatching("hopper"))).toEqual(["grace@example.net"]);
  expect(emails(await contactsMatching("no-such-contact"))).toEqual([]);

  // An absent search returns the whole audience.
  expect(await contactsMatching(null)).toHaveLength(seed.length);
  expect(await listContacts(principal)).toHaveLength(seed.length);

  // LIKE metacharacters are literal, not wildcards.
  expect(emails(await contactsMatching("a_b"))).toEqual(["a_b@example.net"]);
  expect(emails(await contactsMatching("%"))).toEqual([]);
  expect(emails(await contactsMatching("%@%"))).toEqual([]);
  expect(emails(await contactsMatching("\\"))).toEqual([]);

  // Audience names filter the same way.
  const audienceNames = async (search: string | null) =>
    (await listAudiences({ actorUserId: adminId, orgId, search })).map((record) => record.name).sort();
  expect(await audienceNames("weekly")).toEqual(["Weekly archive", "Weekly readers"]);
  expect(await audienceNames("DIGEST")).toEqual(["Product digest"]);
  expect(await audienceNames("%")).toEqual([]);
  expect(await audienceNames(null)).toHaveLength(3);

  // A contact search must never rescope the audience's own counts, which are
  // what the console's "delete all unsubscribed" control is labelled from.
  expect(await contactsMatching("ada")).toHaveLength(1);
  const record = await getAudience({ actorUserId: adminId, audienceId: weekly.id, orgId });
  expect(record.contactCount).toBe(6);
  expect(record.activeContactCount).toBe(4);
  expect(record.contactCount - record.activeContactCount).toBe(2);

  // And the bulk delete stays whole-audience regardless of any search.
  const removed = await deleteUnsubscribedContacts({ actorUserId: adminId, audienceId: weekly.id, orgId });
  expect(removed.deleted).toBe(2);
  expect(await listContacts(principal)).toHaveLength(4);
});

test("the console reads contacts a page at a time", async () => {
  const orgId = crypto.randomUUID();
  const adminId = crypto.randomUUID();
  await seedOrgUsers(local, {
    members: [{ orgId, role: "admin", userId: adminId }],
    orgs: [orgId],
  });
  const audience = await createAudience({ actorUserId: adminId, orgId, payload: { name: "Large" } });
  const rows = Array.from({ length: 250 }, (_, index) => {
    const number = String(index).padStart(3, "0");
    return `reader${number}@example.net,${index % 2 ? "Odd" : "Even"}`;
  });
  await importContacts({
    actorUserId: adminId,
    audienceId: audience.id,
    csv: ["email,name", ...rows].join("\n"),
    orgId,
  });
  const read = async (page: number, search?: string) => {
    const { contacts: found, ...rest } = await listContactPage({
      actorUserId: adminId,
      audienceId: audience.id,
      orgId,
      page,
      search,
    });
    return { first: found[0]?.email, length: found.length, ...rest };
  };
  expect(await read(1)).toEqual({
    first: "reader000@example.net",
    length: 100,
    page: 1,
    total: 250,
    totalPages: 3,
  });
  const last = { first: "reader200@example.net", length: 50, page: 3, total: 250, totalPages: 3 };
  expect(await read(3)).toEqual(last);
  // Deleting the last contact of the last page must not leave an empty one.
  for (const beyond of [4, 1_000, Number.MAX_SAFE_INTEGER]) expect(await read(beyond)).toEqual(last);
  for (const invalid of [0, -1, 1.5, Number.NaN]) expect((await read(invalid)).page).toBe(1);
  expect(await read(2, "odd")).toEqual({
    first: "reader201@example.net",
    length: 25,
    page: 2,
    total: 125,
    totalPages: 2,
  });
  expect(await read(1, "nobody")).toMatchObject({ length: 0, page: 1, total: 0, totalPages: 1 });
});

test("createContact and updateContact commit in a single guarded D1 batch", async () => {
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
    payload: { name: "Single batch contacts" },
  });

  // Member cannot create or update contacts and writes nothing.
  await expect(
    createContact({
      actorUserId: memberId,
      audienceId: audience.id,
      orgId,
      payload: { email: "nope@example.net" },
    }),
  ).rejects.toBeInstanceOf(AuthorizationError);
  expect(await listContacts({ actorUserId: adminId, audienceId: audience.id, orgId })).toHaveLength(0);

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
    const created = await createContact({
      actorUserId: adminId,
      audienceId: audience.id,
      orgId,
      payload: { email: "batched@example.net", name: "Ada" },
    });
    expect(batchCalls).toBe(1);
    expect(standaloneStatements).toBe(0);

    batchCalls = 0;
    standaloneStatements = 0;
    const updated = await updateContact({
      actorUserId: adminId,
      audienceId: audience.id,
      contactId: created.id,
      orgId,
      payload: { name: "Ada Lovelace" },
    });
    expect(updated.name).toBe("Ada Lovelace");
    expect(batchCalls).toBe(1);
    expect(standaloneStatements).toBe(0);

    batchCalls = 0;
    standaloneStatements = 0;
    const secondAudience = await createAudience({
      actorUserId: adminId,
      orgId,
      payload: { name: "Atomic Audience" },
    });
    expect(secondAudience.name).toBe("Atomic Audience");
    expect(batchCalls).toBe(1);
    expect(standaloneStatements).toBe(0);
  } finally {
    (local.db as unknown as { batch: typeof local.db.batch }).batch = originalBatch;
    local.sqlite.query = originalQuery;
  }

  // Member cannot create an audience and writes nothing.
  await expect(
    createAudience({
      actorUserId: memberId,
      orgId,
      payload: { name: "Denied Audience" },
    }),
  ).rejects.toBeInstanceOf(AuthorizationError);
  expect(await local.db.select().from(audiences).where(eq(audiences.orgId, orgId))).toHaveLength(2);

  // Concurrent demotion before importContacts write batch commits zero updates or inserts.
  const importRace = interleaveBeforeNextBatch(local, async () => {
    await local.db
      .update(orgMembers)
      .set({ role: "member" })
      .where(and(eq(orgMembers.orgId, orgId), eq(orgMembers.userId, adminId)));
  });
  try {
    await expect(
      importContacts({
        actorUserId: adminId,
        audienceId: audience.id,
        csv: "email,name\nbatched@example.net,Mutated\nnewcomer@example.net,New\n",
        orgId,
      }),
    ).rejects.toBeInstanceOf(AuthorizationError);
    expect(importRace.fired()).toBe(true);
  } finally {
    importRace.restore();
  }
  const afterRace = await local.db
    .select({ email: contacts.email, name: contacts.name })
    .from(contacts)
    .where(eq(contacts.audienceId, audience.id));
  expect(afterRace).toEqual([{ email: "batched@example.net", name: "Ada Lovelace" }]);
});

test("importContacts updates >100 existing contacts in bulk statements and preserves earlier opt-outs", async () => {
  const orgId = crypto.randomUUID();
  const adminId = `bulk-update-admin-${crypto.randomUUID()}`;
  await seedOrgUsers(local, {
    members: [{ orgId, role: "admin", userId: adminId }],
    orgs: [orgId],
  });
  const audience = await createAudience({
    actorUserId: adminId,
    orgId,
    payload: { name: "Bulk update audience" },
  });

  const initialCsv = [
    "email,name",
    ...Array.from({ length: 120 }, (_, i) => `member-${i}@bulk.example,Old ${i}`),
  ].join("\n");
  const t1 = new Date("2026-09-01T00:00:00.000Z");
  await importContacts({
    actorUserId: adminId,
    audienceId: audience.id,
    csv: initialCsv,
    now: t1,
    orgId,
  });

  // Suppress member-0 before re-import so bulk update applies unsubscribed_at.
  await createSuppression({
    actorUserId: adminId,
    now: t1,
    orgId,
    payload: { email: "member-0@bulk.example", reason: "unsubscribed" },
  });
  // Also mark member-1 unsubscribed with an earlier timestamp that must be preserved.
  const earlierUnsub = new Date("2026-08-01T00:00:00.000Z");
  await local.db
    .update(contacts)
    .set({ unsubscribedAt: earlierUnsub })
    .where(and(eq(contacts.audienceId, audience.id), eq(contacts.email, "member-1@bulk.example")));

  // Re-import updating all 120 rows (setting member-2 name to empty/null).
  const updateCsv = [
    "email,name",
    ...Array.from({ length: 120 }, (_, i) =>
      i === 2 ? `member-${i}@bulk.example,` : `member-${i}@bulk.example,New ${i}`,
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

  const t2 = new Date("2026-09-02T00:00:00.000Z");
  try {
    const result = await importContacts({
      actorUserId: adminId,
      audienceId: audience.id,
      csv: updateCsv,
      now: t2,
      orgId,
    });
    expect(result.updated).toBe(120);
    expect(result.created).toBe(0);
    // Bulk json_each UPDATE: read batch + write batch each use O(1) statements, not 120!
    expect(batchStatementCounts).toHaveLength(2);
    expect(batchStatementCounts[1]).toBeLessThanOrEqual(5);
  } finally {
    (local.db as unknown as { batch: typeof local.db.batch }).batch = originalBatch;
  }

  const allContacts = await listContacts({
    actorUserId: adminId,
    audienceId: audience.id,
    orgId,
  });
  const byEmail = new Map(allContacts.map((c) => [c.email, c]));
  expect(byEmail.get("member-0@bulk.example")?.name).toBe("New 0");
  expect(byEmail.get("member-0@bulk.example")?.unsubscribedAt?.toISOString()).toBe(
    t1.toISOString(),
  );
  expect(byEmail.get("member-1@bulk.example")?.name).toBe("New 1");
  expect(byEmail.get("member-1@bulk.example")?.unsubscribedAt?.toISOString()).toBe(
    earlierUnsub.toISOString(),
  );
  expect(byEmail.get("member-2@bulk.example")?.name).toBeNull();
  expect(byEmail.get("member-119@bulk.example")?.name).toBe("New 119");

  await expect(
    importContacts({
      actorUserId: adminId,
      audienceId: audience.id,
      csv: "email\nx@bulk.example\n",
      now: new Date("invalid"),
      orgId,
    }),
  ).rejects.toBeInstanceOf(RangeError);

  // Control characters in audience/contact search terms are normalized cleanly.
  const foundAudiences = await listAudiences({
    actorUserId: adminId,
    orgId,
    search: "Bulk\r\nupdate",
  });
  expect(foundAudiences.map((a) => a.id)).toEqual([audience.id]);
  const foundContacts = await listContacts({
    actorUserId: adminId,
    audienceId: audience.id,
    orgId,
    search: "New\t119",
  });
  expect(foundContacts.map((c) => c.email)).toEqual(["member-119@bulk.example"]);
});

test("importing addresses without a name column keeps the names already stored", async () => {
  const orgId = crypto.randomUUID();
  const actorUserId = crypto.randomUUID();
  await seedOrgUsers(local, {
    members: [{ orgId, role: "admin", userId: actorUserId }],
    orgs: [orgId],
  });
  const audience = await createAudience({ actorUserId, orgId, payload: { name: "Readers" } });
  const run = (csv: string) =>
    importContacts({ actorUserId, audienceId: audience.id, csv, orgId });
  const names = async () =>
    Object.fromEntries(
      (await local.db.select().from(contacts)).map(({ email, name }) => [email, name]),
    );

  await run("email,name\nada@example.net,Ada\ngrace@example.net,Grace");
  expect(await run("email\nada@example.net\nnew@example.net")).toMatchObject({
    created: 1,
    unchanged: 1,
    updated: 0,
  });
  expect(await names()).toEqual({
    "ada@example.net": "Ada",
    "grace@example.net": "Grace",
    "new@example.net": null,
  });

  // A name column is an instruction, so a blank cell still clears the name.
  await run("email,name\nada@example.net,\ngrace@example.net,Grace H.");
  expect(await names()).toMatchObject({ "ada@example.net": null, "grace@example.net": "Grace H." });
});
