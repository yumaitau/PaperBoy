import "./support/d1-test-env";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { installTestDatabase, type LocalDatabase } from "../src/db/local";
import { apiKeys, orgMembers, orgs, users } from "../src/db/schema";
import { AuthorizationError } from "../src/lib/authorization";
import { createApiKey, revokeApiKey, updateApiKey } from "../src/lib/api-keys";

const organizations = await import("../src/lib/organizations");

// Suppression, broadcast-pause and queueEmail assertions from the old
// security-audit-fixes-postgres test belong to modules ported elsewhere.

let local: LocalDatabase;
const signUpBefore = process.env.PAPERBOY_PUBLIC_SIGNUP_ENABLED;
beforeEach(() => {
  local = installTestDatabase();
});
afterEach(() => {
  local.close();
  if (signUpBefore === undefined) delete process.env.PAPERBOY_PUBLIC_SIGNUP_ENABLED;
  else process.env.PAPERBOY_PUBLIC_SIGNUP_ENABLED = signUpBefore;
});

test("audit fixes: key minting, creator checks, member removal, invites", async () => {
  const { db } = local;
  const orgId = crypto.randomUUID();
  const [ownerId, adminId, agencyId, memberId, inviteeId] = Array.from({ length: 5 }, () => crypto.randomUUID());
  const inviteEmail = `${crypto.randomUUID()}@example.test`;
  await db.insert(orgs).values({ id: orgId, name: "Audit fixes" });
  await db.insert(users).values(
    [ownerId, adminId, agencyId, memberId].map((id) => ({ email: `${id}@example.test`, id, name: "Tester" })),
  );
  await db.insert(users).values({ email: inviteEmail, id: inviteeId, name: "Invitee" });
  await db.insert(orgMembers).values([
    { orgId, role: "owner", userId: ownerId },
    { orgId, role: "admin", userId: adminId },
    { orgId, role: "agency", userId: agencyId },
    { orgId, role: "member", userId: memberId },
  ]);

  // A scoped test key cannot mint a live key or widen beyond its own scopes.
  const scopedKey = { environment: "test", scopes: ["apiKeys.create", "templates.read"] as never };
  await expect(
    createApiKey({ actorUserId: adminId, callingKey: scopedKey, environment: "live", name: "x", orgId }),
  ).rejects.toMatchObject({ code: "INVALID_ENVIRONMENT" });
  await expect(
    createApiKey({ actorUserId: adminId, callingKey: scopedKey, environment: "test", name: "x", orgId, scopes: ["messages.send"] }),
  ).rejects.toMatchObject({ code: "INVALID_SCOPES" });
  const inherited = await createApiKey({ actorUserId: adminId, callingKey: scopedKey, environment: "test", name: "x", orgId });
  expect(inherited.scopes).toEqual(["apiKeys.create", "templates.read"] as never);

  // Agency cannot rescope (or disable) an owner's key.
  const ownerKey = await createApiKey({ actorUserId: ownerId, environment: "test", name: "owner", orgId, scopes: ["messages.send"] });
  for (const scopes of [null, []]) {
    await expect(
      updateApiKey({ actorUserId: agencyId, apiKeyId: ownerKey.id, orgId, scopes }),
    ).rejects.toMatchObject({ code: "INVALID_SCOPES" });
  }
  const [unchanged] = await db.select({ scopes: apiKeys.scopes }).from(apiKeys).where(eq(apiKeys.id, ownerKey.id));
  expect(unchanged.scopes).toEqual(["messages.send"]);

  // Test calling keys cannot revoke live keys, and admins cannot revoke an owner's key.
  const liveOwnerKey = await createApiKey({ actorUserId: ownerId, environment: "live", name: "live-owner", orgId });
  await expect(revokeApiKey({
    actorUserId: ownerId,
    apiKeyId: liveOwnerKey.id,
    callingKey: { environment: "test", scopes: ["apiKeys.revoke"] },
    orgId,
  })).rejects.toMatchObject({ code: "KEY_NOT_FOUND" });
  await expect(revokeApiKey({ actorUserId: adminId, apiKeyId: ownerKey.id, orgId }))
    .rejects.toBeInstanceOf(AuthorizationError);

  // Removing a member revokes their keys.
  const adminKey = await createApiKey({ actorUserId: adminId, environment: "test", name: "admin", orgId });
  const [adminMembership] = await db.select({ id: orgMembers.id }).from(orgMembers).where(eq(orgMembers.userId, adminId));
  await organizations.removeOrganizationMember({ actorUserId: ownerId, membershipId: adminMembership.id });
  const [revoked] = await db.select({ revokedAt: apiKeys.revokedAt }).from(apiKeys).where(eq(apiKeys.id, adminKey.id));
  expect(revoked.revokedAt).toBeInstanceOf(Date);

  // Invites: address alone is not proof of ownership.
  const { invitation: invite, invitationToken } = await organizations.inviteOrganizationMember({
    actorUserId: ownerId, email: inviteEmail, orgId, role: "admin",
  });
  process.env.PAPERBOY_PUBLIC_SIGNUP_ENABLED = "false";
  expect(await organizations.canCreateAccountForEmail(inviteEmail)).toBe(false);
  expect(await organizations.canCreateAccountForEmail(inviteEmail, crypto.randomUUID())).toBe(false);
  expect(await organizations.canCreateAccountForEmail(inviteEmail, invite.id)).toBe(false);
  expect(await organizations.canCreateAccountForEmail(inviteEmail, invitationToken)).toBe(true);
  await expect(organizations.acceptOrganizationInvitation({
    email: inviteEmail, invitationId: invite.id, proof: "verified-session", userId: inviteeId,
  })).rejects.toMatchObject({ code: "INVITATION_REQUIRES_LINK" });
  await organizations.acceptOrganizationInvitation({
    email: inviteEmail, invitationToken, proof: "invite-link", userId: inviteeId,
  });
  const [invitee] = await db.select({ emailVerified: users.emailVerified }).from(users).where(eq(users.id, inviteeId));
  expect(invitee.emailVerified).toBe(true);

  // Owners cannot be invited and members cannot invite.
  await expect(organizations.inviteOrganizationMember({
    actorUserId: ownerId, email: "x@example.test", orgId, role: "owner",
  })).rejects.toMatchObject({ code: "INVALID_ROLE" });
  await expect(organizations.inviteOrganizationMember({
    actorUserId: memberId, email: "x@example.test", orgId, role: "member",
  })).rejects.toBeInstanceOf(AuthorizationError);
  await expect(organizations.inviteOrganizationMember({
    actorUserId: ownerId, email: `${memberId}@example.test`, orgId, role: "member",
  })).rejects.toMatchObject({ code: "ALREADY_MEMBER" });
});

test("concurrent key edits are serialised by guarded writes, not lost", async () => {
  const { db } = local;
  const orgId = crypto.randomUUID();
  const adminId = crypto.randomUUID();
  await db.insert(orgs).values({ id: orgId, name: "Races" });
  await db.insert(users).values({ email: `${adminId}@example.test`, id: adminId, name: "Admin" });
  await db.insert(orgMembers).values({ orgId, role: "admin", userId: adminId });
  const key = await createApiKey({ actorUserId: adminId, environment: "live", name: "start", orgId });

  await Promise.all(["a", "b", "c"].map((name) =>
    updateApiKey({ actorUserId: adminId, apiKeyId: key.id, name, orgId }),
  ));
  const { listApiKeyAuditEvents } = await import("../src/lib/api-keys");
  const updates = (await listApiKeyAuditEvents({ actorUserId: adminId, orgId }))
    .filter((event) => event.action === "updated")
    .reverse();
  // Every audited rename starts from the value the previous one left behind.
  let previous = "start";
  for (const event of updates) {
    const change = event.details!.changes!.name!;
    expect(change.from).toBe(previous);
    previous = change.to as string;
  }
  const [stored] = await db.select({ name: apiKeys.name }).from(apiKeys).where(eq(apiKeys.id, key.id));
  expect(stored.name).toBe(previous);

  // Concurrent revokes write exactly one audit row.
  await Promise.all([1, 2, 3].map(() => revokeApiKey({ actorUserId: adminId, apiKeyId: key.id, orgId })));
  const revokes = (await listApiKeyAuditEvents({ actorUserId: adminId, orgId }))
    .filter((event) => event.action === "revoked");
  expect(revokes).toHaveLength(1);
});
