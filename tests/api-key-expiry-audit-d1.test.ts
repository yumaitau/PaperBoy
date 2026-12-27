import "./support/d1-test-env";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { and, eq } from "drizzle-orm";
import { installTestDatabase, type LocalDatabase } from "../src/db/local";
import { apiKeyAuditEvents, apiKeys, orgMembers, orgs, users } from "../src/db/schema";
import { generateApiKey } from "../src/lib/api-key-crypto";
import { apiKeyApiServices } from "../src/lib/api-key-http";
import { AuthorizationError } from "../src/lib/authorization";
import {
  ApiKeyError,
  authenticateApiKey,
  createApiKey,
  deleteApiKey,
  listApiKeyAuditEvents,
  listApiKeys,
  revokeApiKey,
  updateApiKey,
} from "../src/lib/api-keys";
import { interleaveBeforeNextBatch } from "./d1-test-helpers";

// organizations.ts imports "server-only"; load it after the test env mock.
const { removeOrganizationMember } = await import("../src/lib/organizations");

let local: LocalDatabase;
beforeEach(() => {
  local = installTestDatabase();
});
afterEach(() => local.close());

const oneDay = 86_400_000;

async function seed() {
  const { db } = local;
  const orgId = crypto.randomUUID();
  const [adminId, memberId, ownerId] = [1, 2, 3].map(() => crypto.randomUUID());
  await db.insert(orgs).values({ id: orgId, name: "Key expiry" });
  await db.insert(users).values([adminId, memberId, ownerId].map((id) => ({
    email: `${id}@example.com`, id, name: "Expiry tester",
  })));
  const memberships = await db.insert(orgMembers).values([
    { orgId, role: "admin", userId: adminId },
    { orgId, role: "member", userId: memberId },
    { orgId, role: "owner", userId: ownerId },
  ]).returning({ id: orgMembers.id, userId: orgMembers.userId });
  const memberMembershipId = memberships.find((row) => row.userId === memberId)!.id;
  return { adminId, memberId, memberMembershipId, orgId, ownerId };
}

test("API key expiry defaults to none, is enforced at request time, and every change is audited", async () => {
  const { db } = local;
  const { adminId, memberId, memberMembershipId, orgId, ownerId } = await seed();
  const actor = { actorUserId: adminId, orgId };

  const forever = await createApiKey({ ...actor, environment: "live", name: "Forever" });
  expect(forever.expiresAt).toBeNull();
  expect(await authenticateApiKey(forever.rawKey)).toBeTruthy();

  await expect(
    createApiKey({ ...actor, environment: "live", expiresAt: new Date(Date.now() - oneDay).toISOString(), name: "Past" }),
  ).rejects.toMatchObject({ code: "INVALID_EXPIRY" });
  await expect(
    createApiKey({ ...actor, environment: "live", expiresAt: "next week", name: "Junk" }),
  ).rejects.toMatchObject({ code: "INVALID_EXPIRY" });
  await expect(
    createApiKey({ ...actor, environment: "live", expiresAt: 123, name: "Number" }),
  ).rejects.toMatchObject({ code: "INVALID_EXPIRY" });
  await expect(
    createApiKey({ ...actor, environment: "live", expiresAt: "2028-02-31T00:00:00Z", name: "Rollover" }),
  ).rejects.toMatchObject({ code: "INVALID_EXPIRY" });
  await expect(
    createApiKey({ ...actor, environment: "live", expiresAt: "2028-06-01T12:00:00", name: "NoZone" }),
  ).rejects.toMatchObject({ code: "INVALID_EXPIRY" });
  await expect(
    createApiKey({ ...actor, environment: "live", name: "Bad\r\nKey" }),
  ).rejects.toMatchObject({ code: "INVALID_NAME" });

  // The console passes a Date computed from its TTL preset.
  const presetExpiry = new Date(Date.now() + 7 * oneDay);
  const preset = await createApiKey({ ...actor, environment: "live", expiresAt: presetExpiry, name: "Preset" });
  expect(preset.expiresAt!.getTime()).toBe(presetExpiry.getTime());
  expect(await authenticateApiKey(preset.rawKey)).toBeTruthy();

  const expiresAt = new Date(Date.now() + oneDay);
  const temporary = await createApiKey({
    ...actor, environment: "live", expiresAt: expiresAt.toISOString(), name: "Temporary",
  });
  expect(temporary.expiresAt!.getTime()).toBe(expiresAt.getTime());
  expect(await authenticateApiKey(temporary.rawKey)).toBeTruthy();

  // Expiry is fixed at creation, so the key only stops working once its time passes.
  await db.update(apiKeys).set({ expiresAt: new Date(Date.now() - 1000) })
    .where(eq(apiKeys.id, temporary.id));
  expect(await authenticateApiKey(temporary.rawKey)).toBeNull();
  const listed = (await listApiKeys(actor)).find((row) => row.id === temporary.id)!;
  expect(listed.expiresAt!.getTime()).toBeLessThan(Date.now());
  // An expired key can still be revoked.
  await revokeApiKey({ ...actor, apiKeyId: temporary.id });

  // Keys created by a member are revoked when that member is removed.
  const memberKey = generateApiKey("live");
  const [memberKeyRow] = await db.insert(apiKeys).values({
    createdByUserId: memberId,
    environment: "live",
    keyHash: memberKey.keyHash,
    keyId: memberKey.keyId,
    name: "Member key",
    orgId,
    scopes: null,
  }).returning({ id: apiKeys.id });
  expect(await authenticateApiKey(memberKey.rawKey)).toBeTruthy();
  // Only owners may remove members.
  await removeOrganizationMember({ actorUserId: ownerId, membershipId: memberMembershipId });
  expect(await authenticateApiKey(memberKey.rawKey)).toBeNull();

  // Renames and scope changes are audited with the previous values; no-op edits are not.
  await updateApiKey({ ...actor, apiKeyId: forever.id, name: "Forever renamed" });
  await updateApiKey({ ...actor, apiKeyId: forever.id, name: "Forever renamed" });
  await updateApiKey({ ...actor, apiKeyId: forever.id, scopes: ["apiKeys.read"] });
  // Re-revoking is a no-op and is not logged twice.
  await revokeApiKey({ ...actor, apiKeyId: temporary.id });

  const events = (await listApiKeyAuditEvents(actor)).reverse();
  const forEvents = events.filter((event) => event.apiKeyId === forever.id);
  expect(forEvents.map((event) => event.action)).toEqual(["created", "updated", "updated"]);
  expect(forEvents[0].expiresAt).toBeNull();
  expect(forEvents[1].details).toEqual({
    changes: { name: { from: "Forever", to: "Forever renamed" } },
  });
  expect(forEvents[2].details).toEqual({
    changes: { scopes: { from: null, to: ["apiKeys.read"] } },
  });
  expect(forEvents[2].scopes).toEqual(["apiKeys.read"]);
  expect(forEvents[2].keyName).toBe("Forever renamed");

  const tempEvents = events.filter((event) => event.apiKeyId === temporary.id);
  expect(tempEvents.map((event) => event.action)).toEqual(["created", "revoked"]);
  expect(tempEvents[0].expiresAt!.getTime()).toBe(expiresAt.getTime());

  const memberEvent = events.find((event) => event.apiKeyId === memberKeyRow.id)!;
  expect(memberEvent.action).toBe("revoked");
  expect(memberEvent.details).toEqual({ reason: "member_removed" });
  expect(memberEvent.actorName).toBe("Expiry tester");
  expect(memberEvent.keyName).toBe("Member key");

  // The removed member can no longer read the org's audit log.
  await expect(listApiKeyAuditEvents({ actorUserId: memberId, orgId }))
    .rejects.toMatchObject({ code: "MEMBERSHIP_REQUIRED" });
  await expect(listApiKeyAuditEvents({ actorUserId: crypto.randomUUID(), orgId }))
    .rejects.toBeInstanceOf(ApiKeyError);
});

test("member removal revokes and audits every live key with its stored scopes", async () => {
  const { db } = local;
  const { adminId, memberId, memberMembershipId, orgId, ownerId } = await seed();
  const keys = [generateApiKey("live"), generateApiKey("test")];
  await db.insert(apiKeys).values(keys.map((key, index) => ({
    createdByUserId: memberId,
    environment: index === 0 ? "live" : "test",
    expiresAt: index === 0 ? new Date(Date.now() + oneDay) : null,
    keyHash: key.keyHash,
    keyId: key.keyId,
    name: `Member key ${index}`,
    orgId,
    scopes: index === 0 ? ["messages.send"] : null,
  })));
  // A key that was already revoked is not revoked or audited again.
  const old = generateApiKey("live");
  await db.insert(apiKeys).values({
    createdByUserId: memberId, environment: "live", keyHash: old.keyHash, keyId: old.keyId,
    name: "Old", orgId, revokedAt: new Date(Date.now() - oneDay),
  });

  await removeOrganizationMember({ actorUserId: ownerId, membershipId: memberMembershipId });
  for (const key of keys) expect(await authenticateApiKey(key.rawKey)).toBeNull();

  const audit = await db.select().from(apiKeyAuditEvents).where(eq(apiKeyAuditEvents.orgId, orgId));
  expect(audit).toHaveLength(2);
  const live = audit.find((row) => row.keyName === "Member key 0")!;
  expect(live.scopes).toEqual(["messages.send"]);
  expect(live.environment).toBe("live");
  expect(live.expiresAt).toBeInstanceOf(Date);
  expect(live.actorUserId).toBe(ownerId);
  expect(audit.find((row) => row.keyName === "Member key 1")!.scopes).toBeNull();

  // A second removal of the same membership fails without writing anything.
  await expect(
    removeOrganizationMember({ actorUserId: ownerId, membershipId: memberMembershipId }),
  ).rejects.toMatchObject({ code: "MEMBERSHIP_REQUIRED" });
  expect(await db.select().from(apiKeyAuditEvents).where(eq(apiKeyAuditEvents.orgId, orgId))).toHaveLength(2);
  // Admins cannot remove the owner; owners cannot remove themselves.
  const [ownerMembership] = await db.select().from(orgMembers).where(eq(orgMembers.userId, ownerId));
  await expect(removeOrganizationMember({ actorUserId: adminId, membershipId: ownerMembership.id })).rejects.toThrow();
  await expect(removeOrganizationMember({ actorUserId: ownerId, membershipId: ownerMembership.id }))
    .rejects.toMatchObject({ code: "CANNOT_REMOVE_SELF" });
});

test("createApiKey rejects control-char expiry padding and oversized scope lists", async () => {
  const { orgId, ownerId } = await seed();
  const futureIso = new Date(Date.now() + oneDay).toISOString();

  await expect(
    createApiKey({
      actorUserId: ownerId,
      environment: "live",
      expiresAt: `${futureIso}\r\n`,
      name: "Padded expiry",
      orgId,
    }),
  ).rejects.toMatchObject({ code: "INVALID_EXPIRY" });

  await expect(
    createApiKey({
      actorUserId: ownerId,
      environment: "live",
      name: "Huge scopes",
      orgId,
      scopes: Array.from({ length: 201 }, () => "messages.read"),
    }),
  ).rejects.toMatchObject({ code: "INVALID_SCOPES" });

  const deduped = await createApiKey({
    actorUserId: ownerId,
    environment: "live",
    name: "Deduped scopes",
    orgId,
    scopes: ["messages.read", "messages.read", "apiKeys.read"],
  });
  expect(deduped.scopes).toEqual(["messages.read", "apiKeys.read"]);
});

test("API key mutations block concurrent demotion or membership removal atomically", async () => {
  const { db } = local;
  const { adminId, orgId, ownerId } = await seed();

  // 1. Concurrent demotion before createApiKey write batch blocks minting and audit row.
  const createRace = interleaveBeforeNextBatch(local, async () => {
    await db
      .update(orgMembers)
      .set({ role: "member" })
      .where(and(eq(orgMembers.orgId, orgId), eq(orgMembers.userId, adminId)));
  });
  try {
    await expect(
      createApiKey({
        actorUserId: adminId,
        environment: "live",
        name: "Raced key",
        orgId,
      }),
    ).rejects.toBeInstanceOf(AuthorizationError);
  } finally {
    createRace.restore();
  }
  expect(createRace.fired()).toBe(true);
  expect(await db.select().from(apiKeys).where(eq(apiKeys.orgId, orgId))).toEqual([]);
  expect(await db.select().from(apiKeyAuditEvents).where(eq(apiKeyAuditEvents.orgId, orgId))).toEqual([]);

  // Restore admin role and create one key for update/revoke/delete race checks.
  await db
    .update(orgMembers)
    .set({ role: "admin" })
    .where(and(eq(orgMembers.orgId, orgId), eq(orgMembers.userId, adminId)));
  const existing = await createApiKey({
    actorUserId: adminId,
    environment: "live",
    name: "Steady key",
    orgId,
  });

  // 2. Concurrent demotion before updateApiKey write batch leaves name & audit untouched.
  const updateRace = interleaveBeforeNextBatch(local, async () => {
    await db
      .update(orgMembers)
      .set({ role: "member" })
      .where(and(eq(orgMembers.orgId, orgId), eq(orgMembers.userId, adminId)));
  });
  try {
    await expect(
      updateApiKey({
        actorUserId: adminId,
        apiKeyId: existing.id,
        name: "Hijacked name",
        orgId,
      }),
    ).rejects.toBeInstanceOf(AuthorizationError);
  } finally {
    updateRace.restore();
  }
  expect(updateRace.fired()).toBe(true);
  const [afterUpdateRace] = await db.select().from(apiKeys).where(eq(apiKeys.id, existing.id));
  expect(afterUpdateRace.name).toBe("Steady key");

  // 3. Concurrent demotion before revokeApiKey write batch blocks revocation and throws.
  await db
    .update(orgMembers)
    .set({ role: "admin" })
    .where(and(eq(orgMembers.orgId, orgId), eq(orgMembers.userId, adminId)));
  const revokeRace = interleaveBeforeNextBatch(local, async () => {
    await db
      .update(orgMembers)
      .set({ role: "member" })
      .where(and(eq(orgMembers.orgId, orgId), eq(orgMembers.userId, adminId)));
  });
  try {
    await expect(
      revokeApiKey({ actorUserId: adminId, apiKeyId: existing.id, orgId }),
    ).rejects.toBeInstanceOf(AuthorizationError);
  } finally {
    revokeRace.restore();
  }
  expect(revokeRace.fired()).toBe(true);
  const [afterRevokeRace] = await db.select().from(apiKeys).where(eq(apiKeys.id, existing.id));
  expect(afterRevokeRace.revokedAt).toBeNull();

  // 4. Concurrent demotion before deleteApiKey write batch blocks deletion.
  await revokeApiKey({ actorUserId: ownerId, apiKeyId: existing.id, orgId });
  await db
    .update(orgMembers)
    .set({ role: "admin" })
    .where(and(eq(orgMembers.orgId, orgId), eq(orgMembers.userId, adminId)));
  const deleteRace = interleaveBeforeNextBatch(local, async () => {
    await db
      .update(orgMembers)
      .set({ role: "member" })
      .where(and(eq(orgMembers.orgId, orgId), eq(orgMembers.userId, adminId)));
  });
  try {
    await expect(
      deleteApiKey({ actorUserId: adminId, apiKeyId: existing.id, orgId }),
    ).rejects.toBeInstanceOf(AuthorizationError);
  } finally {
    deleteRace.restore();
  }
  expect(deleteRace.fired()).toBe(true);
  const [stillPresent] = await db.select().from(apiKeys).where(eq(apiKeys.id, existing.id));
  expect(stillPresent).toBeTruthy();
  const auditActions = (await db.select().from(apiKeyAuditEvents).where(eq(apiKeyAuditEvents.apiKeyId, existing.id)))
    .map((row) => row.action);
  expect(auditActions).toEqual(["created", "revoked"]);
});

test("a key lent for a while cannot make one that lasts longer", async () => {
  const { orgId, ownerId } = await seed();
  const actor = { actorUserId: ownerId, orgId };
  const inDays = (days: number) => new Date(Date.now() + days * 86_400_000);
  const principalOf = async (rawKey: string) => (await authenticateApiKey(rawKey))!;
  const lent = await createApiKey({ ...actor, environment: "live", expiresAt: inDays(1), name: "Lent" });
  const own = await createApiKey({ ...actor, environment: "live", name: "Own" });
  const make = async (rawKey: string, expires_at?: string | null) =>
    apiKeyApiServices.create(await principalOf(rawKey), { expires_at, name: "Made" });

  for (const later of [undefined, null, inDays(2).toISOString()]) {
    await expect(make(lent.rawKey, later)).rejects.toMatchObject({ code: "EXPIRES_AFTER_CALLING_KEY" });
  }
  expect(await listApiKeys(actor)).toHaveLength(2);
  const made = await make(lent.rawKey, lent.expiresAt!.toISOString());
  await expect(make(made.rawKey)).rejects.toMatchObject({ code: "EXPIRES_AFTER_CALLING_KEY" });
  expect((await make(own.rawKey)).expiresAt).toBeNull();
});
