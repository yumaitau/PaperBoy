import "./support/d1-test-env";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { installTestDatabase, type LocalDatabase } from "../src/db/local";
import { apiKeyAuditEvents, apiKeys, broadcasts, orgMembers, orgs, users } from "../src/db/schema";
import {
  authenticateApiKey,
  createApiKey,
  deleteApiKey,
  listApiKeyAuditEvents,
  listApiKeys,
  revokeApiKey,
} from "../src/lib/api-keys";

let local: LocalDatabase;
beforeEach(() => {
  local = installTestDatabase();
});
afterEach(() => local.close());

test("revoked API key deletion enforces permissions, waits for broadcasts, and removes the key", async () => {
  const { db } = local;
  const orgId = crypto.randomUUID();
  const otherOrgId = crypto.randomUUID();
  const [adminId, memberId, outsiderId] = [1, 2, 3].map(() => crypto.randomUUID());
  await db.insert(orgs).values([
    { id: orgId, name: "Key deletion" },
    { id: otherOrgId, name: "Other tenant" },
  ]);
  await db.insert(users).values([adminId, memberId, outsiderId].map((id) => ({
    email: `${id}@example.com`, id, name: "Key deletion tester",
  })));
  await db.insert(orgMembers).values([
    { orgId, role: "admin", userId: adminId },
    { orgId: otherOrgId, role: "admin", userId: adminId },
    { orgId, role: "member", userId: memberId },
  ]);

  const key = await createApiKey({ actorUserId: adminId, environment: "test", name: "Delete me", orgId });
  const input = { actorUserId: adminId, apiKeyId: key.id, orgId };
  await expect(deleteApiKey(input)).rejects.toMatchObject({ code: "KEY_NOT_REVOKED" });
  expect(await authenticateApiKey(key.rawKey)).toBeTruthy();
  await revokeApiKey(input);
  await expect(deleteApiKey({ ...input, actorUserId: memberId })).rejects.toThrow();
  await expect(deleteApiKey({ ...input, actorUserId: outsiderId })).rejects.toMatchObject({ code: "MEMBERSHIP_REQUIRED" });
  await expect(deleteApiKey({ ...input, orgId: otherOrgId })).rejects.toMatchObject({ code: "KEY_NOT_FOUND" });
  await expect(deleteApiKey({ ...input, apiKeyId: crypto.randomUUID() })).rejects.toMatchObject({ code: "KEY_NOT_FOUND" });
  expect(await listApiKeys(input)).toHaveLength(1);
  await expect(listApiKeyAuditEvents({ actorUserId: memberId, orgId })).rejects.toThrow();

  const template = {
    createdByUserId: adminId, environment: "test" as const, from: "sender@example.com",
    orgId, apiKeyId: key.id, templateName: "Example", templateSubject: "Example", templateText: "Example",
  };
  const [historical, scheduled] = await db.insert(broadcasts).values([
    { ...template, name: "Historical broadcast", status: "completed" as const },
    { ...template, name: "Queued broadcast", scheduledFor: new Date(Date.now() + 86_400_000), status: "scheduled" as const },
  ]).returning({ id: broadcasts.id });

  // A scheduled or running broadcast would fall back to its creator's
  // membership once the key reference is cleared, so deletion must wait.
  await expect(deleteApiKey(input)).rejects.toMatchObject({ code: "KEY_IN_USE" });
  await db.update(broadcasts).set({ cancelledAt: new Date(), status: "cancelled" })
    .where(eq(broadcasts.id, scheduled.id));

  await deleteApiKey(input);
  await expect(deleteApiKey(input)).rejects.toMatchObject({ code: "KEY_NOT_FOUND" });
  expect(await listApiKeys(input)).toEqual([]);
  expect(await authenticateApiKey(key.rawKey)).toBeNull();
  expect(await db.select().from(apiKeys).where(eq(apiKeys.id, key.id))).toEqual([]);

  const [history] = await db.select().from(broadcasts).where(eq(broadcasts.id, historical.id));
  expect(history.apiKeyId).toBeNull();
  expect(history.createdByUserId).toBe(adminId);
  expect(history.status).toBe("completed");

  const events = (await listApiKeyAuditEvents({ actorUserId: adminId, orgId }))
    .filter((event) => event.apiKeyId === key.id)
    .reverse();
  expect(events.map((event) => event.action)).toEqual(["created", "revoked", "deleted"]);
  expect(events[2].keyName).toBe("Delete me");
  expect(events[2].keyPublicId).toBe(key.keyId);
  expect(events[2].actorName).toBe("Key deletion tester");

  // Audit rows outlive the key they describe.
  const stored = await db.select().from(apiKeyAuditEvents).where(eq(apiKeyAuditEvents.apiKeyId, key.id));
  expect(stored).toHaveLength(3);
});

test("a stored production key authenticates unchanged after a row copy", async () => {
  const { db } = local;
  const { generateApiKey } = await import("../src/lib/api-key-crypto");
  const orgId = crypto.randomUUID();
  await db.insert(orgs).values({ id: orgId, name: "Copied" });
  // Simulate a row copied verbatim from PostgreSQL: same id, keyId and hash.
  const generated = generateApiKey("live");
  const id = crypto.randomUUID();
  await local.sqlite.run(
    `insert into api_keys (id, org_id, name, key_id, key_hash, environment, scopes, created_at)
     values (?, ?, 'Copied key', ?, ?, 'live', '["messages.send"]', ?)`,
    [id, orgId, generated.keyId, generated.keyHash, Date.now()],
  );
  const principal = await authenticateApiKey(generated.rawKey);
  expect(principal).toEqual({
    actorUserId: null,
    apiKeyId: id,
    environment: "live",
    orgId,
    scopes: ["messages.send"],
  });
  expect(await authenticateApiKey(`${generated.rawKey}x`)).toBeNull();
});

test("legacy soft-deleted API keys are rejected everywhere and admins cannot delete owner keys", async () => {
  const { db } = local;
  const { getApiKey, updateApiKey } = await import("../src/lib/api-keys");
  const { generateApiKey } = await import("../src/lib/api-key-crypto");
  const orgId = crypto.randomUUID();
  const ownerId = crypto.randomUUID();
  const adminId = crypto.randomUUID();
  await db.insert(orgs).values({ id: orgId, name: "Key hardening" });
  await db.insert(users).values([
    { email: `${ownerId}@example.com`, id: ownerId, name: "Owner" },
    { email: `${adminId}@example.com`, id: adminId, name: "Admin" },
  ]);
  await db.insert(orgMembers).values([
    { orgId, role: "owner", userId: ownerId },
    { orgId, role: "admin", userId: adminId },
  ]);

  // Legacy soft-deleted row with deletedAt set (and revokedAt null) must not authenticate or be read/mutated.
  const softDeleted = generateApiKey("live");
  const [softRow] = await db
    .insert(apiKeys)
    .values({
      createdByUserId: ownerId,
      deletedAt: new Date(),
      environment: "live",
      keyHash: softDeleted.keyHash,
      keyId: softDeleted.keyId,
      name: "Soft deleted",
      orgId,
    })
    .returning({ id: apiKeys.id });

  expect(await authenticateApiKey(softDeleted.rawKey)).toBeNull();
  await expect(
    getApiKey({ actorUserId: ownerId, apiKeyId: softRow.id, orgId }),
  ).rejects.toMatchObject({ code: "KEY_NOT_FOUND" });
  await expect(
    updateApiKey({ actorUserId: ownerId, apiKeyId: softRow.id, name: "Nope", orgId }),
  ).rejects.toMatchObject({ code: "KEY_NOT_FOUND" });
  await expect(
    revokeApiKey({ actorUserId: ownerId, apiKeyId: softRow.id, orgId }),
  ).rejects.toMatchObject({ code: "KEY_NOT_FOUND" });
  await expect(
    deleteApiKey({ actorUserId: ownerId, apiKeyId: softRow.id, orgId }),
  ).rejects.toMatchObject({ code: "KEY_NOT_FOUND" });

  // An admin cannot delete a revoked key created by an owner.
  const ownerKey = await createApiKey({
    actorUserId: ownerId,
    environment: "live",
    name: "Owner key",
    orgId,
  });
  // Nor may they rename it, and they are told so, as the key is there for them to see.
  await expect(
    updateApiKey({ actorUserId: adminId, apiKeyId: ownerKey.id, name: "Mine", orgId }),
  ).rejects.toMatchObject({ name: "AuthorizationError" });
  await revokeApiKey({ actorUserId: ownerId, apiKeyId: ownerKey.id, orgId });
  await expect(
    deleteApiKey({ actorUserId: adminId, apiKeyId: ownerKey.id, orgId }),
  ).rejects.toThrow();
  await deleteApiKey({ actorUserId: ownerId, apiKeyId: ownerKey.id, orgId });
});

test("API key operations enforce membership and permissions before validation or ID lookup and guard NaN limits", async () => {
  const { db } = local;
  const { AuthorizationError } = await import("../src/lib/authorization");
  const { updateApiKey } = await import("../src/lib/api-keys");
  const orgId = crypto.randomUUID();
  const adminId = crypto.randomUUID();
  const memberId = crypto.randomUUID();
  const outsiderId = crypto.randomUUID();
  await db.insert(orgs).values({ id: orgId, name: "Key auth ordering" });
  await db.insert(users).values([adminId, memberId, outsiderId].map((id) => ({
    email: `${id}@example.com`, id, name: "Auth tester",
  })));
  await db.insert(orgMembers).values([
    { orgId, role: "admin", userId: adminId },
    { orgId, role: "member", userId: memberId },
  ]);

  // Auth runs before input validation on createApiKey.
  await expect(
    createApiKey({ actorUserId: memberId, environment: "invalid", name: "", orgId }),
  ).rejects.toBeInstanceOf(AuthorizationError);
  await expect(
    createApiKey({ actorUserId: outsiderId, environment: "invalid", name: "", orgId }),
  ).rejects.toMatchObject({ code: "MEMBERSHIP_REQUIRED" });

  // Auth runs before key-ID lookup on updateApiKey and revokeApiKey (no existence oracle).
  const missingKeyId = crypto.randomUUID();
  await expect(
    updateApiKey({ actorUserId: memberId, apiKeyId: missingKeyId, name: "New", orgId }),
  ).rejects.toBeInstanceOf(AuthorizationError);
  await expect(
    updateApiKey({ actorUserId: outsiderId, apiKeyId: missingKeyId, name: "New", orgId }),
  ).rejects.toMatchObject({ code: "MEMBERSHIP_REQUIRED" });
  await expect(
    revokeApiKey({ actorUserId: memberId, apiKeyId: missingKeyId, orgId }),
  ).rejects.toBeInstanceOf(AuthorizationError);
  await expect(
    revokeApiKey({ actorUserId: outsiderId, apiKeyId: missingKeyId, orgId }),
  ).rejects.toMatchObject({ code: "MEMBERSHIP_REQUIRED" });

  // NaN limit falls back safely instead of failing SQLite LIMIT.
  const auditEvents = await listApiKeyAuditEvents({
    actorUserId: adminId,
    limit: Number.NaN,
    orgId,
  });
  expect(auditEvents).toEqual([]);

  // Invalid non-UUID key IDs return KEY_NOT_FOUND after permission checks.
  const { getApiKey } = await import("../src/lib/api-keys");
  await expect(
    getApiKey({ actorUserId: adminId, apiKeyId: "not-a-uuid", orgId }),
  ).rejects.toMatchObject({ code: "KEY_NOT_FOUND" });
  await expect(
    updateApiKey({ actorUserId: adminId, apiKeyId: "not-a-uuid", name: "Valid", orgId }),
  ).rejects.toMatchObject({ code: "KEY_NOT_FOUND" });
  await expect(
    revokeApiKey({ actorUserId: adminId, apiKeyId: "not-a-uuid", orgId }),
  ).rejects.toMatchObject({ code: "KEY_NOT_FOUND" });
  await expect(
    deleteApiKey({ actorUserId: adminId, apiKeyId: "not-a-uuid", orgId }),
  ).rejects.toMatchObject({ code: "KEY_NOT_FOUND" });

  // REST apiKeyApiServices also checks org membership/role before payload or ID validation.
  const { apiKeyApiServices } = await import("../src/lib/api-key-http");
  const outsiderPrincipal = {
    actorUserId: outsiderId,
    apiKeyId: crypto.randomUUID(),
    environment: "live" as const,
    orgId,
    scopes: null,
  };
  await expect(
    apiKeyApiServices.create(outsiderPrincipal, { unknown_field: true }),
  ).rejects.toMatchObject({ code: "MEMBERSHIP_REQUIRED" });
  await expect(
    apiKeyApiServices.get(outsiderPrincipal, "not-a-uuid"),
  ).rejects.toMatchObject({ code: "MEMBERSHIP_REQUIRED" });
  await expect(
    apiKeyApiServices.update(outsiderPrincipal, "not-a-uuid", { unknown_field: true }),
  ).rejects.toMatchObject({ code: "MEMBERSHIP_REQUIRED" });
  await expect(
    apiKeyApiServices.revoke(outsiderPrincipal, "not-a-uuid"),
  ).rejects.toMatchObject({ code: "MEMBERSHIP_REQUIRED" });

  // Authorized admin still gets INVALID_INPUT for unknown fields on create/update.
  const adminPrincipal = { ...outsiderPrincipal, actorUserId: adminId };
  await expect(
    apiKeyApiServices.create(adminPrincipal, {
      name: "CI",
      scope: ["messages.send"],
    }),
  ).rejects.toMatchObject({ code: "INVALID_INPUT" });
  await expect(
    apiKeyApiServices.update(adminPrincipal, missingKeyId, {
      expires_at: "2028-01-01T00:00:00Z",
      name: "CI",
    }),
  ).rejects.toMatchObject({ code: "INVALID_INPUT" });

  // Explicit environment: null is rejected rather than defaulting to principal.environment.
  await expect(
    apiKeyApiServices.create(adminPrincipal, {
      environment: null,
      name: "Null Env",
    }),
  ).rejects.toMatchObject({ code: "INVALID_ENVIRONMENT" });

  // listApiKeys, getApiKey, and updateApiKey populate masked display strings.
  const minted = await createApiKey({
    actorUserId: adminId,
    environment: "live",
    name: "Display check",
    orgId,
  });
  const [listed] = await listApiKeys({ actorUserId: adminId, orgId });
  expect(listed.display).toBe(minted.display);
  const fetched = await getApiKey({ actorUserId: adminId, apiKeyId: minted.id, orgId });
  expect(fetched.display).toBe(minted.display);
  const updated = await updateApiKey({
    actorUserId: adminId,
    apiKeyId: minted.id,
    name: "Display renamed",
    orgId,
  });
  expect(updated.display).toBe(minted.display);
});

test("last use is written at most once a minute, and revocation still applies at once", async () => {
  const { db } = local;
  const orgId = crypto.randomUUID();
  const actorUserId = crypto.randomUUID();
  await db.insert(orgs).values({ id: orgId, name: "Key use" });
  await db.insert(users).values({ email: "use@example.com", id: actorUserId, name: "Key user" });
  await db.insert(orgMembers).values({ orgId, role: "admin", userId: actorUserId });
  const key = await createApiKey({ actorUserId, environment: "test", name: "Busy", orgId });
  const lastUsed = async () =>
    (await db.select({ at: apiKeys.lastUsedAt }).from(apiKeys).where(eq(apiKeys.id, key.id)))[0].at;
  const setLastUsed = (at: Date) =>
    db.update(apiKeys).set({ lastUsedAt: at }).where(eq(apiKeys.id, key.id));

  expect(await lastUsed()).toBeNull();
  expect(await authenticateApiKey(key.rawKey)).toBeTruthy();
  expect(await lastUsed()).toBeInstanceOf(Date);

  const recent = new Date(Date.now() - 30_000);
  await setLastUsed(recent);
  expect(await authenticateApiKey(key.rawKey)).toBeTruthy();
  expect(await lastUsed()).toEqual(recent);

  // Older than the resolution, or ahead of the clock: record this use.
  for (const stale of [-120_000, 120_000]) {
    const at = new Date(Date.now() + stale);
    await setLastUsed(at);
    expect(await authenticateApiKey(key.rawKey)).toBeTruthy();
    expect(await lastUsed()).not.toEqual(at);
  }

  await revokeApiKey({ actorUserId, apiKeyId: key.id, orgId });
  expect(await authenticateApiKey(key.rawKey)).toBeNull();
});
