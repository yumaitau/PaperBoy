import "./support/d1-test-env";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { installTestDatabase, type LocalDatabase } from "../src/db/local";
import * as schema from "../src/db/schema";
import { AuthorizationError } from "../src/lib/authorization";
import { createApiKey } from "../src/lib/api-keys";
import { interleaveBeforeNextBatch } from "./d1-test-helpers";

const organizations = await import("../src/lib/organizations");
const invites = await import("../src/lib/organization-invites");
const { paperBoyMcpInvitationServices: services } = await import("../src/mcp/invitation-services");

let local: LocalDatabase;
const priorSignup = process.env.PAPERBOY_PUBLIC_SIGNUP_ENABLED;
beforeEach(() => {
  process.env.PAPERBOY_PUBLIC_SIGNUP_ENABLED = "false";
  local = installTestDatabase();
});
afterEach(() => {
  local.close();
  if (priorSignup === undefined) delete process.env.PAPERBOY_PUBLIC_SIGNUP_ENABLED;
  else process.env.PAPERBOY_PUBLIC_SIGNUP_ENABLED = priorSignup;
});

const notFound = { code: "INVITATION_NOT_FOUND" };
const noProof = (error: { code?: string }) =>
  ["INVITATION_NOT_FOUND", "INVITATION_REQUIRES_LINK"].includes(error.code ?? "");

async function seed() {
  const { db } = local;
  const orgId = crypto.randomUUID();
  const [ownerId, memberId, recipientId, legacyId] = [1, 2, 3, 4].map(() => crypto.randomUUID());
  const email = `${recipientId}@example.test`;
  const legacyEmail = `${legacyId}@example.test`;
  await db.insert(schema.orgs).values({ id: orgId, name: "Invitation security" });
  await db.insert(schema.users).values([
    { email: `${ownerId}@example.test`, emailVerified: true, id: ownerId, name: "Owner" },
    { email: `${memberId}@example.test`, id: memberId, name: "Reader" },
    { email, id: recipientId, name: "Unverified recipient" },
    { email: legacyEmail, id: legacyId, name: "Legacy recipient" },
  ]);
  await db.insert(schema.orgMembers).values([
    { orgId, role: "owner", userId: ownerId },
    { orgId, role: "member", userId: memberId },
  ]);
  return { email, legacyEmail, legacyId, memberId, orgId, ownerId, recipientId };
}

test("invitation IDs are not inbox proof; emailed tokens and verified legacy recipients work", async () => {
  const { db } = local;
  const { email, legacyEmail, legacyId, memberId, orgId, ownerId, recipientId } = await seed();

  // Existing IDs were already disclosed and must not verify an unverified account.
  const [legacy] = await db.insert(schema.orgInvites)
    .values({ email: legacyEmail, invitedByUserId: ownerId, orgId, role: "admin" })
    .returning();
  expect(await organizations.canCreateAccountForEmail(legacyEmail, legacy.id)).toBe(false);
  const legacyRejected = await organizations.acceptOrganizationInvitation({
    email: legacyEmail, invitationToken: legacy.id, proof: "invite-link", userId: legacyId,
  }).catch((error) => error);
  expect(noProof(legacyRejected)).toBe(true);
  await db.update(schema.users).set({ emailVerified: true }).where(eq(schema.users.id, legacyId));
  expect((await organizations.findOrganizationInvitationForLink(legacy.id))!.requiresVerifiedEmail).toBe(true);
  await organizations.acceptOrganizationInvitation({
    email: legacyEmail, invitationToken: legacy.id, proof: "invite-link", userId: legacyId,
  });

  // The invite-and-email path records the invitation even when the outbox
  // cannot queue mail (no ready sender here), and never returns the token.
  const result = await invites.inviteAndEmailOrganizationMember({ actorUserId: ownerId, email, orgId, role: "admin" });
  expect(result.invitation.email).toBe(email);
  const [stored] = await db.select().from(schema.orgInvites).where(eq(schema.orgInvites.id, result.invitation.id));
  expect(stored.tokenHash).toMatch(/^[0-9a-f]{64}$/);

  // Issue a fresh token we can observe; the public ID still cannot redeem.
  const issued = await organizations.inviteOrganizationMember({ actorUserId: ownerId, email, orgId, role: "admin" });
  const token = issued.invitationToken;
  expect(issued.invitation.id).toBe(result.invitation.id);
  expect(token).not.toBe(result.invitation.id);
  const [reissued] = await db.select().from(schema.orgInvites).where(eq(schema.orgInvites.id, issued.invitation.id));
  expect(reissued.tokenHash).toBe(createHash("sha256").update(token).digest("hex"));

  const listed = await services.list({
    actorUserId: memberId, apiKeyId: crypto.randomUUID(), environment: "live", orgId, scopes: ["members.read"],
  });
  expect(() => services.invite(
    { actorUserId: ownerId, apiKeyId: crypto.randomUUID(), environment: "test", orgId, scopes: ["members.invite"] },
    { email: `${crypto.randomUUID()}@example.test`, role: "member" },
  )).toThrow(expect.objectContaining({ name: "AuthorizationError" }));
  const pending = await organizations.listPendingInvitationsForUser(email);
  for (const data of [result, listed, pending]) {
    expect(JSON.stringify(data).includes(token)).toBe(false);
    expect(JSON.stringify(data).includes(reissued.tokenHash!)).toBe(false);
  }
  expect(listed.find((row) => row.email === email)!.id).toBe(result.invitation.id);
  expect(await organizations.canCreateAccountForEmail(email, result.invitation.id)).toBe(false);
  expect(await organizations.canCreateAccountForEmail(email, token)).toBe(true);
  expect(await organizations.canCreateAccountForEmail("wrong@example.test", token)).toBe(false);
  expect(await organizations.findOrganizationInvitationForLink(result.invitation.id)).toBeNull();
  await expect(organizations.acceptOrganizationInvitation({
    email, invitationToken: result.invitation.id, proof: "invite-link", userId: recipientId,
  })).rejects.toMatchObject(notFound);
  const sessionRejected = await organizations.acceptOrganizationInvitation({
    email, invitationId: result.invitation.id, proof: "verified-session", userId: recipientId,
  }).catch((error) => error);
  expect(noProof(sessionRejected)).toBe(true);
  await expect(organizations.acceptOrganizationInvitation({
    email, invitationToken: token, proof: "invite-link", userId: memberId,
  })).rejects.toMatchObject(notFound);

  // Reissuing rotates the proof; neither the old token nor the public ID can redeem it.
  const renewed = await organizations.inviteOrganizationMember({ actorUserId: ownerId, email, orgId, role: "admin" });
  expect(renewed.invitation.id).toBe(result.invitation.id);
  expect(renewed.invitationToken).not.toBe(token);
  expect(await organizations.canCreateAccountForEmail(email, token)).toBe(false);
  await expect(organizations.acceptOrganizationInvitation({
    email, invitationToken: token, proof: "invite-link", userId: recipientId,
  })).rejects.toMatchObject(notFound);
  await db.update(schema.orgInvites).set({ revokedAt: new Date() }).where(eq(schema.orgInvites.id, renewed.invitation.id));
  expect(await organizations.canCreateAccountForEmail(email, renewed.invitationToken)).toBe(false);
  await expect(organizations.acceptOrganizationInvitation({
    email, invitationToken: renewed.invitationToken, proof: "invite-link", userId: recipientId,
  })).rejects.toMatchObject(notFound);
  await db.update(schema.orgInvites).set({ revokedAt: null }).where(eq(schema.orgInvites.id, renewed.invitation.id));
  await organizations.acceptOrganizationInvitation({
    email, invitationToken: renewed.invitationToken, proof: "invite-link", userId: recipientId,
  });
  expect(await organizations.canCreateAccountForEmail(email, renewed.invitationToken)).toBe(false);
  await expect(organizations.acceptOrganizationInvitation({
    email, invitationToken: renewed.invitationToken, proof: "invite-link", userId: recipientId,
  })).rejects.toMatchObject(notFound);

  const [recipient] = await db.select().from(schema.users).where(eq(schema.users.id, recipientId));
  expect(recipient.emailVerified).toBe(true);
  expect(recipient.activeOrgId).toBe(orgId);
  const members = await db.select().from(schema.orgMembers).where(eq(schema.orgMembers.orgId, orgId));
  expect(members.find((row) => row.userId === recipientId)!.role).toBe("admin");
  expect(members.find((row) => row.userId === memberId)!.role).toBe("member");
});

test("withdrawing an invitation stops its link until the person is invited again", async () => {
  const { email, memberId, orgId, ownerId, recipientId } = await seed();
  const issued = await organizations.inviteOrganizationMember({ actorUserId: ownerId, email, orgId, role: "member" });
  const invitationId = issued.invitation.id;
  const revoke = (actorUserId: string, id = invitationId, org = orgId) =>
    organizations.revokeOrganizationInvitation({ actorUserId, invitationId: id, orgId: org });

  // Only someone who may invite, in the same organisation, can withdraw it.
  await expect(revoke(memberId)).rejects.toBeInstanceOf(AuthorizationError);
  await expect(revoke(recipientId)).rejects.toMatchObject({ code: "MEMBERSHIP_REQUIRED" });
  const otherOrgId = crypto.randomUUID();
  await local.db.insert(schema.orgs).values({ id: otherOrgId, name: "Other" });
  await local.db.insert(schema.orgMembers).values({ orgId: otherOrgId, role: "owner", userId: ownerId });
  await expect(revoke(ownerId, invitationId, otherOrgId)).rejects.toMatchObject(notFound);
  await expect(revoke(ownerId, "not-an-id")).rejects.toMatchObject(notFound);
  expect(await organizations.listOrganizationInvitations(orgId)).toHaveLength(1);

  await revoke(ownerId);
  expect(await organizations.listOrganizationInvitations(orgId)).toEqual([]);
  expect(await organizations.listPendingInvitationsForUser(email)).toEqual([]);
  expect(await organizations.canCreateAccountForEmail(email, issued.invitationToken)).toBe(false);
  await expect(organizations.acceptOrganizationInvitation({
    email, invitationToken: issued.invitationToken, proof: "invite-link", userId: recipientId,
  })).rejects.toMatchObject(notFound);
  await expect(revoke(ownerId)).rejects.toMatchObject(notFound);

  const again = await organizations.inviteOrganizationMember({ actorUserId: ownerId, email, orgId, role: "member" });
  await organizations.acceptOrganizationInvitation({
    email, invitationToken: again.invitationToken, proof: "invite-link", userId: recipientId,
  });
  // An accepted invitation is a membership now; withdrawing it does nothing.
  await expect(revoke(ownerId, again.invitation.id)).rejects.toMatchObject(notFound);
});

test("a concurrent second accept of one invitation cannot double-apply", async () => {
  const { email, orgId, ownerId, recipientId } = await seed();
  const { invitationToken } = await organizations.inviteOrganizationMember({ actorUserId: ownerId, email, orgId, role: "member" });
  const results = await Promise.allSettled([1, 2, 3].map(() =>
    organizations.acceptOrganizationInvitation({ email, invitationToken, proof: "invite-link", userId: recipientId }),
  ));
  expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
  for (const result of results) {
    if (result.status === "rejected") expect(result.reason).toMatchObject(notFound);
  }
  const members = await local.db.select().from(schema.orgMembers).where(eq(schema.orgMembers.userId, recipientId));
  expect(members).toHaveLength(1);
});

test("default workspace provisioning is idempotent under concurrent first sign-ins", async () => {
  const userId = crypto.randomUUID();
  await local.db.insert(schema.users).values({ email: `${userId}@example.test`, id: userId, name: "Ada" });
  const seedUser = { activeOrgId: null, defaultOrgId: null, id: userId, name: "Ada" };
  const results = await Promise.all([1, 2, 3, 4].map(() => organizations.ensureDefaultOrganization(seedUser)));
  const orgIds = new Set(results.map((result) => result.defaultOrgId));
  expect(orgIds.size).toBe(1);
  const memberships = await local.db.select().from(schema.orgMembers).where(eq(schema.orgMembers.userId, userId));
  expect(memberships).toHaveLength(1);
  expect(memberships[0].role).toBe("owner");
  const [org] = await local.db.select().from(schema.orgs).where(eq(schema.orgs.id, [...orgIds][0]));
  expect(org.name).toBe("Ada's workspace");
  // No orphan organisations were created by losing provisioners.
  expect(await local.db.select().from(schema.orgs)).toHaveLength(1);

  const context = await organizations.getActiveOrganizationContext(userId);
  expect(context).toMatchObject({ id: org.id, role: "owner", userId });
  await expect(organizations.ensureDefaultOrganization({ ...seedUser, id: crypto.randomUUID() }))
    .rejects.toMatchObject({ code: "USER_NOT_FOUND" });
});

test("inviteOrganizationMember runs in one guarded batch and accept/remove guard against concurrent TOCTOU races", async () => {
  const { db } = local;
  const { email, memberId, orgId, ownerId, recipientId } = await seed();
  const [memberMembership] = await db
    .select({ id: schema.orgMembers.id })
    .from(schema.orgMembers)
    .where(and(eq(schema.orgMembers.orgId, orgId), eq(schema.orgMembers.userId, memberId)));

  // 1. inviteOrganizationMember commits in 1 single D1 batch.
  let batchCalls = 0;
  let standaloneStatements = 0;
  let insideBatch = false;
  const originalBatch = db.batch.bind(db);
  const originalQuery = local.sqlite.query.bind(local.sqlite);
  (db as unknown as { batch: typeof db.batch }).batch = (async (
    statements: Parameters<typeof db.batch>[0],
  ) => {
    batchCalls += 1;
    insideBatch = true;
    try {
      return await originalBatch(statements);
    } finally {
      insideBatch = false;
    }
  }) as unknown as typeof db.batch;
  local.sqlite.query = ((...args: Parameters<typeof local.sqlite.query>) => {
    if (!insideBatch) standaloneStatements += 1;
    return originalQuery(...args);
  }) as typeof local.sqlite.query;
  let invitationToken: string;
  try {
    const issued = await organizations.inviteOrganizationMember({
      actorUserId: ownerId,
      email,
      orgId,
      role: "member",
    });
    invitationToken = issued.invitationToken;
    expect(batchCalls).toBe(1);
    expect(standaloneStatements).toBe(0);
  } finally {
    (db as unknown as { batch: typeof db.batch }).batch = originalBatch;
    local.sqlite.query = originalQuery;
  }

  // 2. acceptOrganizationInvitation writes nothing if the user's email changes before the accept batch.
  const emailChangeRace = interleaveBeforeNextBatch(local, async () => {
    await db
      .update(schema.users)
      .set({ email: `other-${recipientId}@example.test` })
      .where(eq(schema.users.id, recipientId));
  });
  try {
    await expect(
      organizations.acceptOrganizationInvitation({
        email,
        invitationToken,
        proof: "invite-link",
        userId: recipientId,
      }),
    ).rejects.toMatchObject(notFound);
    expect(emailChangeRace.fired()).toBe(true);
  } finally {
    emailChangeRace.restore();
  }
  const [unchangedRecipient] = await db
    .select({ activeOrgId: schema.users.activeOrgId, emailVerified: schema.users.emailVerified })
    .from(schema.users)
    .where(eq(schema.users.id, recipientId));
  expect(unchangedRecipient?.emailVerified).toBe(false);
  expect(unchangedRecipient?.activeOrgId).toBeNull();
  expect(
    await db.select().from(schema.orgMembers).where(eq(schema.orgMembers.userId, recipientId)),
  ).toHaveLength(0);

  // 3. removeOrganizationMember writes nothing (and does not revoke keys) if actor is concurrently demoted.
  const memberKey = await createApiKey({
    actorUserId: ownerId,
    environment: "test",
    name: "Member key",
    orgId,
  });
  await db
    .update(schema.apiKeys)
    .set({ createdByUserId: memberId })
    .where(eq(schema.apiKeys.id, memberKey.id));
  const demoteActorRace = interleaveBeforeNextBatch(local, async () => {
    await db
      .update(schema.orgMembers)
      .set({ role: "member" })
      .where(and(eq(schema.orgMembers.orgId, orgId), eq(schema.orgMembers.userId, ownerId)));
  });
  try {
    await expect(
      organizations.removeOrganizationMember({
        actorUserId: ownerId,
        membershipId: memberMembership!.id,
        orgId,
      }),
    ).rejects.toBeInstanceOf(AuthorizationError);
    expect(demoteActorRace.fired()).toBe(true);
  } finally {
    demoteActorRace.restore();
  }
  const [stillMember] = await db
    .select({ id: schema.orgMembers.id })
    .from(schema.orgMembers)
    .where(eq(schema.orgMembers.id, memberMembership!.id));
  expect(stillMember?.id).toBe(memberMembership!.id);
  const [unrevokedKey] = await db
    .select({ revokedAt: schema.apiKeys.revokedAt })
    .from(schema.apiKeys)
    .where(eq(schema.apiKeys.id, memberKey.id));
  expect(unrevokedKey?.revokedAt).toBeNull();
});
