import { afterEach, beforeEach, expect, test } from "bun:test";
import { and, count, eq } from "drizzle-orm";
import type { LocalDatabase } from "../src/db/local";
import { audiences, contacts, emailSuppressions, messages, apiKeys, orgMembers } from "../src/db/schema";
import { createAudience, createContact, updateContact } from "../src/lib/audiences";
import { generateApiKey } from "../src/lib/api-key-crypto";
import { AuthorizationError } from "../src/lib/authorization";
import { EmailError } from "../src/lib/email-core";
import { SuppressionError } from "../src/lib/suppression-core";
import {
  createSuppression,
  deleteSuppression,
  getSuppression,
  importSuppressions,
  listSuppressions,
  updateSuppression,
} from "../src/lib/suppressions";
import {
  installD1TestDatabase,
  interleaveBeforeNextBatch,
  rejection,
  seedOrgUsers,
} from "./d1-test-helpers";

let local: LocalDatabase;

beforeEach(() => {
  local = installD1TestDatabase();
});
afterEach(() => local.close());

test("suppression CRUD and CSV stay tenant-bound before provider queueing", async () => {
  const { db } = local;
  const firstOrgId = crypto.randomUUID();
  const secondOrgId = crypto.randomUUID();
  const apiKeyId = crypto.randomUUID();
  const adminId = `suppression-admin-${crypto.randomUUID()}`;
  const agencyId = `suppression-agency-${crypto.randomUUID()}`;
  const memberId = `suppression-member-${crypto.randomUUID()}`;
  const generatedKey = generateApiKey("test");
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
    name: "Suppression integration",
    orgId: firstOrgId,
  });

  const created = await createSuppression({
    actorUserId: adminId,
    now: new Date("2026-08-24T04:00:00.000Z"),
    orgId: firstOrgId,
    payload: { email: "Blocked@Example.NET", reason: "manual" },
  });
  expect(created.email).toBe("blocked@example.net");
  expect(created.reason).toBe("manual");
  expect(created.updatedAt.toISOString()).toBe("2026-08-24T04:00:00.000Z");

  {
    const error = await rejection(
      createSuppression({
        actorUserId: adminId,
        orgId: firstOrgId,
        payload: { email: "blocked@example.net" },
      }),
    );
    expect(error instanceof SuppressionError && error.code === "SUPPRESSION_EXISTS").toBe(true);
  }
  const memberList = await listSuppressions({ actorUserId: memberId, orgId: firstOrgId });
  expect(memberList.map((row) => row.id)).toEqual([created.id]);
  await expect(
    createSuppression({
      actorUserId: memberId,
      orgId: firstOrgId,
      payload: { email: "member-change@example.net" },
    }),
  ).rejects.toBeInstanceOf(AuthorizationError);
  const agencyCreated = await createSuppression({
    actorUserId: agencyId,
    orgId: firstOrgId,
    payload: { email: "agency-block@example.net", reason: "manual" },
  });
  await expect(
    deleteSuppression({ actorUserId: agencyId, orgId: firstOrgId, suppressionId: agencyCreated.id }),
  ).rejects.toBeInstanceOf(AuthorizationError);
  // Moving an address lifts it for the original one, so it needs delete rights too.
  await expect(
    updateSuppression({
      actorUserId: agencyId,
      orgId: firstOrgId,
      payload: { email: "moved@example.net" },
      suppressionId: agencyCreated.id,
    }),
  ).rejects.toBeInstanceOf(AuthorizationError);
  await deleteSuppression({ actorUserId: adminId, orgId: firstOrgId, suppressionId: agencyCreated.id });
  {
    const error = await rejection(
      getSuppression({ actorUserId: adminId, orgId: secondOrgId, suppressionId: created.id }),
    );
    expect(error instanceof SuppressionError && error.code === "SUPPRESSION_NOT_FOUND").toBe(true);
  }

  const updated = await updateSuppression({
    actorUserId: adminId,
    now: new Date("2026-08-24T04:01:00.000Z"),
    orgId: firstOrgId,
    payload: { reason: "bounced" },
    suppressionId: created.id,
  });
  expect(updated.reason).toBe("bounced");
  expect(updated.updatedAt.toISOString()).toBe("2026-08-24T04:01:00.000Z");

  const csv = [
    "email,reason",
    "blocked@example.net,manual",
    "blocked@example.net,complained",
    "imported@example.net,manual",
    "imported@example.net,bounced",
    "",
  ].join("\n");
  const imported = await importSuppressions({
    actorUserId: adminId,
    csv,
    now: new Date("2026-08-24T04:02:00.000Z"),
    orgId: firstOrgId,
  });
  expect(imported).toEqual({
    created: 1,
    importedAt: new Date("2026-08-24T04:02:00.000Z"),
    inputRows: 4,
    unchanged: 0,
    uniqueRows: 2,
    updated: 1,
  });
  const replay = await importSuppressions({
    actorUserId: adminId,
    csv,
    now: new Date("2026-08-24T04:03:00.000Z"),
    orgId: firstOrgId,
  });
  expect(replay.created).toBe(0);
  expect(replay.updated).toBe(0);
  expect(replay.unchanged).toBe(2);
  const filtered = await listSuppressions({
    actorUserId: adminId,
    filter: { query: "BLOCKED", reason: "complained" },
    orgId: firstOrgId,
  });
  expect(filtered.map((row) => [row.email, row.reason])).toEqual([
    ["blocked@example.net", "complained"],
  ]);
  const [escalated] = await db
    .select()
    .from(emailSuppressions)
    .where(eq(emailSuppressions.id, created.id));
  expect(escalated!.updatedAt.toISOString()).toBe("2026-08-24T04:02:00.000Z");

  {
    const error = await rejection(
      importSuppressions({
        actorUserId: adminId,
        csv: "email\nwould-import@example.net\nnot an address\n",
        orgId: firstOrgId,
      }),
    );
    expect(error instanceof SuppressionError && error.code === "VALIDATION_ERROR").toBe(true);
  }
  const countFor = async (orgId: string) =>
    (
      await db
        .select({ value: count() })
        .from(emailSuppressions)
        .where(eq(emailSuppressions.orgId, orgId))
    )[0]!.value;
  expect(await countFor(firstOrgId)).toBe(2);

  {
    const { queueEmail } = await import("../src/lib/messages");
    const error = await rejection(
      queueEmail({
        payload: {
          from: "sender@example.com",
          subject: "Must stop before Cloudflare or SMTP",
          text: "This must not create a provider queue row.",
          to: "blocked@example.net",
        },
        principal,
      }),
    );
    expect(
      error instanceof EmailError &&
        error.code === "RECIPIENT_SUPPRESSED" &&
        error.issues[0]!.message.includes("complaint"),
    ).toBe(true);
    expect(
      (await db.select({ value: count() }).from(messages).where(eq(messages.orgId, firstOrgId)))[0]!
        .value,
    ).toBe(0);
  }

  await deleteSuppression({ actorUserId: adminId, orgId: firstOrgId, suppressionId: created.id });
  {
    const { queueEmail } = await import("../src/lib/messages");
    const queued = await queueEmail({
      payload: {
        from: "sender@example.com",
        subject: "Allowed only after explicit removal",
        text: "Queued, but no adapter is invoked by this test.",
        to: "blocked@example.net",
      },
      principal,
    });
    expect(queued.status).toBe("queued");
  }

  const otherTenant = await createSuppression({
    actorUserId: adminId,
    orgId: secondOrgId,
    payload: { email: "blocked@example.net", reason: "manual" },
  });
  expect(otherTenant.email).toBe("blocked@example.net");
});

test("large suppression imports stay under D1 parameter limits and unsubscribe contacts atomically", async () => {
  const orgId = crypto.randomUUID();
  const adminId = crypto.randomUUID();
  await seedOrgUsers(local, { members: [{ orgId, role: "admin", userId: adminId }], orgs: [orgId] });
  const [audience] = await local.db
    .insert(audiences)
    .values({ name: "Readers", orgId })
    .returning();
  const emails = Array.from({ length: 300 }, (_, i) => `u${i}@bulk.example`);
  for (let offset = 0; offset < emails.length; offset += 8) {
    await local.db.insert(contacts).values(
      emails.slice(offset, offset + 8).map((email) => ({ audienceId: audience!.id, email, orgId })),
    );
  }
  const now = new Date("2026-09-01T00:00:00.000Z");
  const result = await importSuppressions({
    actorUserId: adminId,
    csv: `email,reason\n${emails.map((email) => `${email},unsubscribed`).join("\n")}\n`,
    now,
    orgId,
  });
  expect(result.created).toBe(300);
  const unsubscribed = await local.db.select().from(contacts).where(eq(contacts.orgId, orgId));
  expect(unsubscribed.every((row) => row.unsubscribedAt?.getTime() === now.getTime())).toBe(true);

  // A single unsubscribed suppression marks the contact in the same batch.
  await local.db.insert(contacts).values({ audienceId: audience!.id, email: "late@bulk.example", orgId });
  await createSuppression({
    actorUserId: adminId,
    now,
    orgId,
    payload: { email: "late@bulk.example", reason: "unsubscribed" },
  });
  const [late] = await local.db.select().from(contacts).where(eq(contacts.email, "late@bulk.example"));
  expect(late!.unsubscribedAt?.getTime()).toBe(now.getTime());
});

test("getSuppression rejects non-members before lookup and updateContact honors existing unsubscribe suppressions", async () => {
  const orgId = crypto.randomUUID();
  const otherOrgId = crypto.randomUUID();
  const adminId = crypto.randomUUID();
  const outsiderId = crypto.randomUUID();
  await seedOrgUsers(local, {
    members: [
      { orgId, role: "admin", userId: adminId },
      { orgId: otherOrgId, role: "admin", userId: outsiderId },
    ],
    orgs: [orgId, otherOrgId],
  });

  const nonMemberError = await rejection(
    getSuppression({
      actorUserId: outsiderId,
      orgId,
      suppressionId: "not-even-a-uuid",
    }),
  );
  expect(
    nonMemberError instanceof SuppressionError &&
      nonMemberError.code === "MEMBERSHIP_REQUIRED",
  ).toBe(true);

  const audience = await createAudience({
    actorUserId: adminId,
    orgId,
    payload: { name: "Updates" },
  });
  expect(audience.contactCount).toBe(0);
  expect(audience.activeContactCount).toBe(0);

  const contact = await createContact({
    actorUserId: adminId,
    audienceId: audience.id,
    orgId,
    payload: { email: "fresh@example.net" },
  });
  expect(contact.unsubscribedAt).toBeNull();

  await createSuppression({
    actorUserId: adminId,
    orgId,
    payload: { email: "opted-out@example.net", reason: "unsubscribed" },
  });

  const movedAt = new Date("2026-09-02T00:00:00.000Z");
  const moved = await updateContact({
    actorUserId: adminId,
    audienceId: audience.id,
    contactId: contact.id,
    now: movedAt,
    orgId,
    payload: { email: "opted-out@example.net" },
  });
  expect(moved.email).toBe("opted-out@example.net");
  expect(moved.unsubscribedAt?.toISOString()).toBe(movedAt.toISOString());
});

test("createSuppression runs in one batch and updateSuppression blocks concurrent demotion before moving an address", async () => {
  const orgId = crypto.randomUUID();
  const adminId = crypto.randomUUID();
  await seedOrgUsers(local, {
    members: [{ orgId, role: "admin", userId: adminId }],
    orgs: [orgId],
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
  let created: Awaited<ReturnType<typeof createSuppression>>;
  try {
    created = await createSuppression({
      actorUserId: adminId,
      orgId,
      payload: { email: "protected@example.net", reason: "manual" },
    });
    expect(batchCalls).toBe(1);
    expect(standaloneStatements).toBe(0);
  } finally {
    (local.db as unknown as { batch: typeof local.db.batch }).batch = originalBatch;
    local.sqlite.query = originalQuery;
  }

  // Demoting admin -> agency (which lacks suppressions.delete) before the write
  // batch must prevent moving the suppression to a different email address.
  const race = interleaveBeforeNextBatch(local, async () => {
    await local.db
      .update(orgMembers)
      .set({ role: "agency" })
      .where(and(eq(orgMembers.orgId, orgId), eq(orgMembers.userId, adminId)));
  });
  try {
    await expect(
      updateSuppression({
        actorUserId: adminId,
        orgId,
        payload: { email: "bypassed@example.net" },
        suppressionId: created.id,
      }),
    ).rejects.toBeInstanceOf(AuthorizationError);
    expect(race.fired()).toBe(true);
  } finally {
    race.restore();
  }
  const [stillProtected] = await local.db
    .select({ email: emailSuppressions.email })
    .from(emailSuppressions)
    .where(eq(emailSuppressions.id, created.id));
  expect(stillProtected?.email).toBe("protected@example.net");

  // Restore admin, create an audience contact, then demote before importSuppressions write batch.
  await local.db
    .update(orgMembers)
    .set({ role: "admin" })
    .where(and(eq(orgMembers.orgId, orgId), eq(orgMembers.userId, adminId)));
  const audience = await createAudience({
    actorUserId: adminId,
    orgId,
    payload: { name: "Import Race" },
  });
  const contact = await createContact({
    actorUserId: adminId,
    audienceId: audience.id,
    orgId,
    payload: { email: "untouched@example.net", name: "Untouched" },
  });

  const importRace = interleaveBeforeNextBatch(local, async () => {
    await local.db
      .update(orgMembers)
      .set({ role: "member" })
      .where(and(eq(orgMembers.orgId, orgId), eq(orgMembers.userId, adminId)));
  });
  try {
    await expect(
      importSuppressions({
        actorUserId: adminId,
        csv: "email,reason\nuntouched@example.net,unsubscribed\nprotected@example.net,complained\n",
        orgId,
      }),
    ).rejects.toBeInstanceOf(AuthorizationError);
    expect(importRace.fired()).toBe(true);
  } finally {
    importRace.restore();
  }

  const remainingSuppressions = await local.db
    .select({ email: emailSuppressions.email, reason: emailSuppressions.reason })
    .from(emailSuppressions)
    .where(eq(emailSuppressions.orgId, orgId));
  expect(remainingSuppressions).toEqual([
    { email: "protected@example.net", reason: "manual" },
  ]);
  const [stillSubscribed] = await local.db
    .select({ unsubscribedAt: contacts.unsubscribedAt })
    .from(contacts)
    .where(eq(contacts.id, contact.id));
  expect(stillSubscribed?.unsubscribedAt).toBeNull();
});
