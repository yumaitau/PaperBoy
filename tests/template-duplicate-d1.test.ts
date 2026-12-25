import { afterEach, beforeEach, expect, test } from "bun:test";
import { and, eq } from "drizzle-orm";
import type { LocalDatabase } from "../src/db/local";
import { emailTemplates, orgMembers } from "../src/db/schema";
import { AuthorizationError } from "../src/lib/authorization";
import {
  createTemplate,
  deleteTemplate,
  duplicateTemplate,
  getTemplate,
  publishTemplate,
  updateTemplate,
} from "../src/lib/templates";
import {
  installD1TestDatabase,
  interleaveBeforeNextBatch,
  seedOrgUsers,
} from "./d1-test-helpers";

let local: LocalDatabase;
let orgId: string;
let actorUserId: string;

beforeEach(async () => {
  local = installD1TestDatabase();
  orgId = crypto.randomUUID();
  actorUserId = crypto.randomUUID();
  await seedOrgUsers(local, {
    members: [{ orgId, role: "admin", userId: actorUserId }],
    orgs: [orgId],
  });
});
afterEach(() => local.close());

test("repeated template duplication retries names without failing the write", async () => {
  const source = await createTemplate({
    actorUserId,
    orgId,
    payload: { name: "Welcome", subject: "Hello", text: "Welcome reader" },
  });
  for (let index = 1; index <= 10; index += 1) {
    const copy = await duplicateTemplate({ actorUserId, orgId, templateId: source.id });
    expect(copy.name).toBe(index === 1 ? "Copy of Welcome" : `Copy ${index} of Welcome`);
    expect(copy.text).toBe(source.text);
    expect(copy.status).toBe("draft");
  }
  await expect(
    duplicateTemplate({ actorUserId, orgId, templateId: source.id }),
  ).rejects.toMatchObject({ code: "TEMPLATE_EXISTS" });
});

test("template names are unique case-insensitively and edits bump the version", async () => {
  const template = await createTemplate({
    actorUserId,
    orgId,
    payload: { name: "Digest", subject: "Hi", text: "Body" },
  });
  await expect(
    createTemplate({ actorUserId, orgId, payload: { name: "DIGEST", subject: "Hi", text: "x" } }),
  ).rejects.toMatchObject({ code: "TEMPLATE_EXISTS" });
  const edited = await Promise.all(
    ["One", "Two", "Three"].map((subject) =>
      updateTemplate({ actorUserId, orgId, payload: { subject }, templateId: template.id }),
    ),
  );
  // Concurrent edits each apply once; none is lost to a version race.
  expect(edited.map((row) => row.version).sort()).toEqual([2, 3, 4]);
  const published = await publishTemplate({ actorUserId, orgId, templateId: template.id });
  expect(published.publishedVersion).toBe(4);
  const again = await publishTemplate({ actorUserId, orgId, templateId: template.id });
  expect(again.publishedAt?.getTime()).toBe(published.publishedAt?.getTime());
  expect(await local.db.select().from(emailTemplates)).toHaveLength(1);
});

test("duplicateTemplate keeps valid UTF-16 when truncating emoji names at 120 chars", async () => {
  const source = await createTemplate({
    actorUserId,
    orgId,
    payload: {
      name: `${"a".repeat(111)}🚀`,
      subject: "Hello",
      text: "Body",
    },
  });
  const copy = await duplicateTemplate({
    actorUserId,
    orgId,
    templateId: source.id,
  });
  expect(copy.name.length).toBeLessThanOrEqual(120);
  expect(copy.name.isWellFormed()).toBe(true);
});

test("template read and mutation helpers enforce membership and role permissions before ID lookup", async () => {
  const memberId = crypto.randomUUID();
  const outsiderId = crypto.randomUUID();
  const otherOrgId = crypto.randomUUID();
  await seedOrgUsers(local, {
    members: [
      { orgId, role: "member", userId: memberId },
      { orgId: otherOrgId, role: "admin", userId: outsiderId },
    ],
    orgs: [otherOrgId],
  });

  const fakeId = "not-a-uuid";
  await expect(
    getTemplate({ actorUserId: outsiderId, orgId, templateId: fakeId }),
  ).rejects.toMatchObject({ code: "MEMBERSHIP_REQUIRED" });
  await expect(
    updateTemplate({ actorUserId: outsiderId, orgId, payload: { subject: "X" }, templateId: fakeId }),
  ).rejects.toMatchObject({ code: "MEMBERSHIP_REQUIRED" });
  await expect(
    publishTemplate({ actorUserId: outsiderId, orgId, templateId: fakeId }),
  ).rejects.toMatchObject({ code: "MEMBERSHIP_REQUIRED" });
  await expect(
    duplicateTemplate({ actorUserId: outsiderId, orgId, templateId: fakeId }),
  ).rejects.toMatchObject({ code: "MEMBERSHIP_REQUIRED" });
  await expect(
    deleteTemplate({ actorUserId: outsiderId, orgId, templateId: fakeId }),
  ).rejects.toMatchObject({ code: "MEMBERSHIP_REQUIRED" });

  await expect(
    updateTemplate({ actorUserId: memberId, orgId, payload: { subject: "X" }, templateId: fakeId }),
  ).rejects.toBeInstanceOf(AuthorizationError);
  await expect(
    publishTemplate({ actorUserId: memberId, orgId, templateId: fakeId }),
  ).rejects.toBeInstanceOf(AuthorizationError);
  await expect(
    duplicateTemplate({ actorUserId: memberId, orgId, templateId: fakeId }),
  ).rejects.toBeInstanceOf(AuthorizationError);
  await expect(
    deleteTemplate({ actorUserId: memberId, orgId, templateId: fakeId }),
  ).rejects.toBeInstanceOf(AuthorizationError);

  // Authorized deleteTemplate commits in one single D1 batch and member cannot delete.
  const created = await createTemplate({
    actorUserId,
    orgId,
    payload: { name: "Single Batch Delete", subject: "Hi", text: "Body" },
  });
  await expect(
    deleteTemplate({ actorUserId: memberId, orgId, templateId: created.id }),
  ).rejects.toBeInstanceOf(AuthorizationError);
  expect(await local.db.select().from(emailTemplates)).toHaveLength(1);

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
    await deleteTemplate({ actorUserId, orgId, templateId: created.id });
    expect(batchCalls).toBe(1);
    expect(standaloneStatements).toBe(0);
  } finally {
    (local.db as unknown as { batch: typeof local.db.batch }).batch = originalBatch;
    local.sqlite.query = originalQuery;
  }
});

test("updateTemplate, publishTemplate, and duplicateTemplate fail closed if actor is concurrently demoted", async () => {
  const source = await createTemplate({
    actorUserId,
    orgId,
    payload: {
      name: `${"a".repeat(110)} trailing`,
      subject: "Initial",
      text: "Body",
    },
  });

  // Truncating at 120 chars trims trailing whitespace cleanly.
  const copy = await duplicateTemplate({ actorUserId, orgId, templateId: source.id });
  expect(copy.name.endsWith(" ")).toBe(false);
  expect(copy.name.length).toBeLessThanOrEqual(120);

  const restoreAdmin = async () => {
    await local.db
      .update(orgMembers)
      .set({ role: "admin" })
      .where(and(eq(orgMembers.orgId, orgId), eq(orgMembers.userId, actorUserId)));
  };
  const demoteAdmin = async () => {
    await local.db
      .update(orgMembers)
      .set({ role: "member" })
      .where(and(eq(orgMembers.orgId, orgId), eq(orgMembers.userId, actorUserId)));
  };

  for (const run of [
    () => updateTemplate({ actorUserId, orgId, payload: { subject: "Mutated" }, templateId: source.id }),
    () => publishTemplate({ actorUserId, orgId, templateId: source.id }),
    () => duplicateTemplate({ actorUserId, orgId, templateId: source.id }),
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

  const rows = await local.db.select().from(emailTemplates);
  expect(rows).toHaveLength(2);
  const unchanged = rows.find((row) => row.id === source.id)!;
  expect(unchanged.subject).toBe("Initial");
  expect(unchanged.status).toBe("draft");

  // createTemplate commits in a single guarded D1 batch and writes nothing when demoted.
  await demoteAdmin();
  await expect(
    createTemplate({
      actorUserId,
      orgId,
      payload: { name: "Blocked", subject: "Nope", text: "Body" },
    }),
  ).rejects.toBeInstanceOf(AuthorizationError);
  expect(await local.db.select().from(emailTemplates)).toHaveLength(2);

  await restoreAdmin();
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
    const created = await createTemplate({
      actorUserId,
      orgId,
      payload: { name: "Atomic Create", subject: "Hi", text: "Body" },
    });
    expect(created.name).toBe("Atomic Create");
    expect(batchCalls).toBe(1);
    expect(standaloneStatements).toBe(0);
  } finally {
    (local.db as unknown as { batch: typeof local.db.batch }).batch = originalBatch;
    local.sqlite.query = originalQuery;
  }
});
