import { createHash, randomUUID } from "node:crypto";
import { and, asc, eq, gt, inArray, isNull, or, sql, type SQL } from "drizzle-orm";
import { db } from "@/db";
import {
  apiKeys,
  orgInvites,
  orgMembers,
  orgs,
  users,
} from "@/db/schema";
import {
  can,
  isInviteableOrgRole,
  isOrgRole,
  requirePermission,
  rolesWithPermission,
  type OrgPermission,
  type OrgRole,
} from "@/lib/authorization";
import { revokeMemberApiKeysStatements } from "@/lib/api-keys";
import { normalizeEmailAddress } from "@/lib/email-core";
import { byName } from "@/lib/name-order";
import { isOrganizationInvitationId } from "@/lib/organization-invite-access";
import { signUpPolicy } from "@/lib/signup-policy";

type UserOrganizationSeed = {
  id: string;
  name: string;
  defaultOrgId?: string | null;
  activeOrgId?: string | null;
};

export type OrganizationContext = {
  id: string;
  name: string;
  role: OrgRole;
  userId: string;
};

export type OrganizationErrorCode =
  | "ALREADY_MEMBER"
  | "CANNOT_CHANGE_OWN_ROLE"
  | "CANNOT_REMOVE_OWNER"
  | "CANNOT_REMOVE_SELF"
  | "INVALID_EMAIL"
  | "INVALID_NAME"
  | "INVALID_ROLE"
  | "INVITATION_NOT_FOUND"
  | "INVITATION_REQUIRES_LINK"
  | "LIVE_KEY_REQUIRED"
  | "MEMBERSHIP_REQUIRED"
  | "OWNER_CANNOT_LEAVE"
  | "USER_NOT_FOUND";

export class OrganizationError extends Error {
  constructor(readonly code: OrganizationErrorCode) {
    super(code);
    this.name = "OrganizationError";
  }
}

function defaultOrganizationName(name: string): string {
  let ownerName = name
    .toWellFormed()
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .trim()
    .slice(0, 80);
  if (/[\ud800-\udbff]$/.test(ownerName)) {
    ownerName = ownerName.slice(0, -1);
  }
  ownerName = ownerName.trimEnd();
  return `${ownerName || "My"}'s workspace`;
}

export function normalizeInviteEmail(value: unknown): string | null {
  if (typeof value !== "string" || /[<>\u0000-\u001f\u007f]/.test(value)) {
    return null;
  }

  return normalizeEmailAddress(value.trim());
}

export function normalizeOrganizationName(value: unknown): string | null {
  if (typeof value !== "string" || /[\u0000-\u001f\u007f]/.test(value)) {
    return null;
  }
  const name = value.trim();
  return name.length >= 1 && name.length <= 120 ? name : null;
}

const MAX_DEFAULT_ORG_PROVISION_ATTEMPTS = 3;

export async function ensureDefaultOrganization(
  user: UserOrganizationSeed,
  attempt = 0,
) {
  if (user.defaultOrgId && user.activeOrgId) {
    return {
      activeOrgId: user.activeOrgId,
      defaultOrgId: user.defaultOrgId,
    };
  }

  const [current] = await db
    .select({
      activeOrgId: users.activeOrgId,
      defaultOrgId: users.defaultOrgId,
      name: users.name,
    })
    .from(users)
    .where(eq(users.id, user.id))
    .limit(1);

  if (!current) {
    throw new OrganizationError("USER_NOT_FOUND");
  }

  if (current.defaultOrgId) {
    const activeOrgId = current.activeOrgId ?? current.defaultOrgId;

    if (!current.activeOrgId) {
      await db
        .update(users)
        .set({ activeOrgId })
        .where(and(eq(users.id, user.id), isNull(users.activeOrgId)));
    }

    return {
      activeOrgId,
      defaultOrgId: current.defaultOrgId,
    };
  }

  // Provision atomically. Every statement is guarded on the user still having
  // no default organisation, so a concurrent provisioner makes this batch a
  // no-op instead of creating a second workspace (the row lock's old job).
  const orgId = crypto.randomUUID();
  const unprovisioned = sql`exists (select 1 from ${users}
    where ${users.id} = ${user.id} and ${users.defaultOrgId} is null)`;
  const now = Date.now();
  // Loaded here because every signed-in page needs this file, but few sign-ins
  // create a workspace, and this brings in the SMTP client.
  const { startingProvider } = await import("@/lib/outbound-provider-configuration");
  const [, , provisioned] = await db.batch([
    db.run(sql`
      insert into ${orgs} (id, name, outbound_provider, created_at, updated_at)
      select ${orgId}, ${defaultOrganizationName(current.name)}, ${startingProvider({ orgId })}, ${now}, ${now}
      where ${unprovisioned}
    `),
    db.run(sql`
      insert into ${orgMembers} (id, org_id, user_id, role, created_at, updated_at)
      select ${crypto.randomUUID()}, ${orgId}, ${user.id}, 'owner', ${now}, ${now}
      where ${unprovisioned}
    `),
    db
      .update(users)
      .set({ activeOrgId: orgId, defaultOrgId: orgId })
      .where(and(eq(users.id, user.id), isNull(users.defaultOrgId)))
      .returning({ id: users.id }),
  ]);

  if (provisioned.length === 1) {
    return { activeOrgId: orgId, defaultOrgId: orgId };
  }

  // Another request provisioned first; use its organisation.
  if (attempt + 1 >= MAX_DEFAULT_ORG_PROVISION_ATTEMPTS) {
    throw new OrganizationError("MEMBERSHIP_REQUIRED");
  }
  return ensureDefaultOrganization(
    {
      activeOrgId: null,
      defaultOrgId: null,
      id: user.id,
      name: user.name,
    },
    attempt + 1,
  );
}

async function findOrganizationContext(
  userId: string,
  orgId?: string | null,
): Promise<OrganizationContext | null> {
  const conditions = [eq(orgMembers.userId, userId)];

  if (orgId) {
    conditions.push(eq(orgMembers.orgId, orgId));
  }

  const [membership] = await db
    .select({
      id: orgs.id,
      name: orgs.name,
      role: orgMembers.role,
    })
    .from(orgMembers)
    .innerJoin(orgs, eq(orgs.id, orgMembers.orgId))
    .where(and(...conditions))
    .orderBy(asc(orgMembers.createdAt), asc(orgMembers.id))
    .limit(1);

  if (!membership || !isOrgRole(membership.role)) {
    return null;
  }

  return {
    id: membership.id,
    name: membership.name,
    role: membership.role,
    userId,
  };
}

export async function getActiveOrganizationContext(
  userId: string,
): Promise<OrganizationContext> {
  const [user] = await db
    .select({
      activeOrgId: users.activeOrgId,
      activeOrgName: orgs.name,
      activeOrgRole: orgMembers.role,
      defaultOrgId: users.defaultOrgId,
      id: users.id,
      name: users.name,
    })
    .from(users)
    .leftJoin(
      orgMembers,
      and(
        eq(orgMembers.userId, users.id),
        eq(orgMembers.orgId, users.activeOrgId),
      ),
    )
    .leftJoin(orgs, eq(orgs.id, orgMembers.orgId))
    .where(eq(users.id, userId))
    .limit(1);

  if (!user) {
    throw new OrganizationError("USER_NOT_FOUND");
  }

  if (
    user.defaultOrgId &&
    user.activeOrgId &&
    user.activeOrgName &&
    user.activeOrgRole &&
    isOrgRole(user.activeOrgRole)
  ) {
    return {
      id: user.activeOrgId,
      name: user.activeOrgName,
      role: user.activeOrgRole,
      userId,
    };
  }

  const ids = await ensureDefaultOrganization(user);
  const active =
    ids.activeOrgId === user.activeOrgId &&
    user.activeOrgName &&
    user.activeOrgRole &&
    isOrgRole(user.activeOrgRole)
      ? {
          id: ids.activeOrgId,
          name: user.activeOrgName,
          role: user.activeOrgRole,
          userId,
        }
      : await findOrganizationContext(userId, ids.activeOrgId);

  if (active) {
    return active;
  }

  const fallback = await findOrganizationContext(userId);

  if (!fallback) {
    await db
      .update(users)
      .set({ activeOrgId: null, defaultOrgId: null })
      .where(eq(users.id, userId));

    const repairedIds = await ensureDefaultOrganization({
      activeOrgId: null,
      defaultOrgId: null,
      id: user.id,
      name: user.name,
    });
    const repaired = await findOrganizationContext(
      userId,
      repairedIds.activeOrgId,
    );

    if (!repaired) {
      throw new OrganizationError("MEMBERSHIP_REQUIRED");
    }

    return repaired;
  }

  await db
    .update(users)
    .set({ activeOrgId: fallback.id })
    .where(eq(users.id, userId));

  return fallback;
}

export async function listUserOrganizations(userId: string) {
  return db
    .select({
      id: orgs.id,
      name: orgs.name,
      role: orgMembers.role,
    })
    .from(orgMembers)
    .innerJoin(orgs, eq(orgs.id, orgMembers.orgId))
    .where(eq(orgMembers.userId, userId))
    .orderBy(byName(orgs.name), asc(orgs.id));
}

export async function listOrganizationMembers(orgId: string) {
  return db
    .select({
      createdAt: orgMembers.createdAt,
      email: users.email,
      id: orgMembers.id,
      name: users.name,
      role: orgMembers.role,
      userId: users.id,
    })
    .from(orgMembers)
    .innerJoin(users, eq(users.id, orgMembers.userId))
    .where(eq(orgMembers.orgId, orgId))
    .orderBy(byName(users.name), asc(orgMembers.id));
}

/** An invitation left in a mailbox is a way in for whoever reads that one day. */
export const INVITATION_DAYS = 30;
const INVITATION_MS = INVITATION_DAYS * 24 * 60 * 60 * 1000;

/**
 * Counted from when it was last sent. That is `updated_at`, as sending one again
 * did not always change `created_at`, and nothing else touches an open one.
 */
const notExpired = (now = Date.now()) => gt(orgInvites.updatedAt, new Date(now - INVITATION_MS));

export async function listOrganizationInvitations(orgId: string) {
  const rows = await db
    .select({
      createdAt: orgInvites.createdAt,
      email: orgInvites.email,
      id: orgInvites.id,
      role: orgInvites.role,
      updatedAt: orgInvites.updatedAt,
    })
    .from(orgInvites)
    .where(
      and(
        eq(orgInvites.orgId, orgId),
        isNull(orgInvites.acceptedAt),
        isNull(orgInvites.revokedAt),
      ),
    )
    .orderBy(asc(orgInvites.createdAt), asc(orgInvites.id));
  return rows.map(({ updatedAt, ...invitation }) => ({
    ...invitation,
    expiresAt: new Date(updatedAt.getTime() + INVITATION_MS),
  }));
}

export async function listPendingInvitationsForUser(email: string) {
  return db
    .select({
      id: orgInvites.id,
      orgId: orgs.id,
      orgName: orgs.name,
      role: orgInvites.role,
    })
    .from(orgInvites)
    .innerJoin(orgs, eq(orgs.id, orgInvites.orgId))
    .where(
      and(
        eq(orgInvites.email, email.trim().toLowerCase()),
        isNull(orgInvites.acceptedAt),
        isNull(orgInvites.revokedAt),
        notExpired(),
      ),
    )
    .orderBy(byName(orgs.name), asc(orgInvites.id));
}

function invitationTokenHash(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

function invitationLinkCondition(token: string) {
  return or(
    eq(orgInvites.tokenHash, invitationTokenHash(token)),
    // Legacy URLs remain usable only by an already verified recipient.
    and(eq(orgInvites.id, token), isNull(orgInvites.tokenHash)),
  );
}

export async function findOrganizationInvitationForLink(token: string) {
  if (!isOrganizationInvitationId(token)) return null;
  const [invitation] = await db
    .select({
      acceptedAt: orgInvites.acceptedAt,
      email: orgInvites.email,
      id: orgInvites.id,
      orgId: orgs.id,
      orgName: orgs.name,
      revokedAt: orgInvites.revokedAt,
      role: orgInvites.role,
      tokenHash: orgInvites.tokenHash,
      updatedAt: orgInvites.updatedAt,
    })
    .from(orgInvites)
    .innerJoin(orgs, eq(orgs.id, orgInvites.orgId))
    .where(invitationLinkCondition(token))
    .limit(1);
  if (!invitation) return null;
  const { tokenHash, updatedAt, ...record } = invitation;
  return {
    ...record,
    expired: !record.acceptedAt && updatedAt.getTime() + INVITATION_MS <= Date.now(),
    requiresVerifiedEmail: tokenHash === null,
  };
}

/** Whether somebody without an invitation may create an account at this moment. */
export async function signUpIsOpen(): Promise<boolean> {
  const policy = signUpPolicy();
  if (policy !== "first") return policy === "open";
  // A workspace without a user is no new installation: somebody has been here.
  const [[user], [org]] = await db.batch([
    db.select({ id: users.id }).from(users).limit(1),
    db.select({ id: orgs.id }).from(orgs).limit(1),
  ]);
  return !user && !org;
}

/**
 * The ID of the account that the "first" setting lets in. It is always the same, so
 * of two people who sign up at the same moment the database refuses one.
 */
export const FIRST_ACCOUNT_ID = "first-account";

/**
 * Why this address may have an account, or null. Only an independent emailed token
 * may authorize invite-only sign-up.
 */
export async function accountAllowedFor(
  email: unknown,
  invitationToken?: string | null,
): Promise<"first" | "invited" | "open" | null> {
  if (await signUpIsOpen()) return signUpPolicy() === "first" ? "first" : "open";
  const normalized = normalizeInviteEmail(email);
  if (!normalized || !isOrganizationInvitationId(invitationToken)) return null;
  const [invitation] = await db
    .select({ id: orgInvites.id })
    .from(orgInvites)
    .where(and(
      eq(orgInvites.email, normalized),
      eq(orgInvites.tokenHash, invitationTokenHash(invitationToken)),
      isNull(orgInvites.acceptedAt),
      isNull(orgInvites.revokedAt),
      notExpired(),
    ))
    .limit(1);
  return invitation ? "invited" : null;
}

export async function canCreateAccountForEmail(
  email: unknown,
  invitationToken?: string | null,
): Promise<boolean> {
  return (await accountAllowedFor(email, invitationToken)) !== null;
}

export async function inviteOrganizationMember(input: {
  actorUserId: string;
  email: unknown;
  orgId: string;
  role: unknown;
}) {
  const email = normalizeInviteEmail(input.email);
  const role = input.role;

  const actorQuery = db
    .select({ role: orgMembers.role })
    .from(orgMembers)
    .where(
      and(
        eq(orgMembers.orgId, input.orgId),
        eq(orgMembers.userId, input.actorUserId),
      ),
    )
    .limit(1);

  if (!email || !isInviteableOrgRole(role)) {
    const [actor] = await actorQuery;
    if (!actor || !isOrgRole(actor.role)) {
      throw new OrganizationError("MEMBERSHIP_REQUIRED");
    }
    requirePermission(actor.role, "members.invite");
    if (!email) {
      throw new OrganizationError("INVALID_EMAIL");
    }
    throw new OrganizationError("INVALID_ROLE");
  }

  const invitationId = randomUUID();
  const invitationToken = randomUUID();
  const tokenHash = invitationTokenHash(invitationToken);
  const now = new Date();
  const actorCanInvite = sql`exists (select 1 from ${orgMembers}
    where ${orgMembers.orgId} = ${input.orgId}
      and ${orgMembers.userId} = ${input.actorUserId}
      and ${inArray(orgMembers.role, rolesWithPermission("members.invite"))})`;
  const alreadyMember = sql`exists (select 1 from ${users}
    inner join ${orgMembers}
      on ${orgMembers.userId} = ${users.id}
      and ${orgMembers.orgId} = ${input.orgId}
    where lower(${users.email}) = ${email})`;

  const [[actor], [existingMember], [invitation]] = await db.batch([
    actorQuery,
    db
      .select({ id: orgMembers.id })
      .from(users)
      .innerJoin(
        orgMembers,
        and(
          eq(orgMembers.userId, users.id),
          eq(orgMembers.orgId, input.orgId),
        ),
      )
      .where(sql`lower(${users.email}) = ${email}`)
      .limit(1),
    db
      .insert(orgInvites)
      .select(
        db
          .select({
            id: sql`${invitationId}`.as("id"),
            orgId: sql`${input.orgId}`.as("org_id"),
            email: sql`${email}`.as("email"),
            tokenHash: sql`${tokenHash}`.as("token_hash"),
            role: sql`${role}`.as("role"),
            invitedByUserId: sql`${input.actorUserId}`.as("invited_by_user_id"),
            acceptedByUserId: sql`null`.as("accepted_by_user_id"),
            acceptedAt: sql`null`.as("accepted_at"),
            revokedAt: sql`null`.as("revoked_at"),
            createdAt: sql`${now.getTime()}`.as("created_at"),
            updatedAt: sql`${now.getTime()}`.as("updated_at"),
          })
          .from(sql`(select 1)`)
          .where(and(actorCanInvite, sql`not ${alreadyMember}`)),
      )
      .onConflictDoUpdate({
        target: [orgInvites.orgId, orgInvites.email],
        set: {
          tokenHash,
          acceptedAt: null,
          acceptedByUserId: null,
          createdAt: now,
          invitedByUserId: input.actorUserId,
          revokedAt: null,
          role,
          updatedAt: now,
        },
      })
      .returning({
        createdAt: orgInvites.createdAt,
        email: orgInvites.email,
        id: orgInvites.id,
        role: orgInvites.role,
      }),
  ]);

  if (!actor || !isOrgRole(actor.role)) {
    throw new OrganizationError("MEMBERSHIP_REQUIRED");
  }

  requirePermission(actor.role, "members.invite");

  if (existingMember) {
    throw new OrganizationError("ALREADY_MEMBER");
  }

  if (!invitation) {
    throw new OrganizationError("INVITATION_NOT_FOUND");
  }

  return { invitation, invitationToken };
}

/** Withdraw a pending invitation. Its emailed link stops working at once. */
export async function revokeOrganizationInvitation(input: {
  actorUserId: string | null;
  invitationId: string;
  orgId: string;
}): Promise<void> {
  if (!input.actorUserId) {
    throw new OrganizationError("MEMBERSHIP_REQUIRED");
  }
  const now = new Date();
  const [[actor], revoked] = await db.batch([
    db
      .select({ role: orgMembers.role })
      .from(orgMembers)
      .where(
        and(
          eq(orgMembers.orgId, input.orgId),
          eq(orgMembers.userId, input.actorUserId),
        ),
      )
      .limit(1),
    db
      .update(orgInvites)
      .set({ revokedAt: now, updatedAt: now })
      .where(
        and(
          eq(orgInvites.id, input.invitationId),
          eq(orgInvites.orgId, input.orgId),
          isNull(orgInvites.acceptedAt),
          isNull(orgInvites.revokedAt),
          sql`exists (select 1 from ${orgMembers}
            where ${orgMembers.orgId} = ${input.orgId}
              and ${orgMembers.userId} = ${input.actorUserId}
              and ${inArray(orgMembers.role, rolesWithPermission("members.invite"))})`,
        ),
      )
      .returning({ id: orgInvites.id }),
  ]);
  if (!actor || !isOrgRole(actor.role)) {
    throw new OrganizationError("MEMBERSHIP_REQUIRED");
  }
  requirePermission(actor.role, "members.invite");
  if (revoked.length === 0) {
    throw new OrganizationError("INVITATION_NOT_FOUND");
  }
}

export async function acceptOrganizationInvitation(input: {
  email: string;
  userId: string;
} & (
  | { proof: "invite-link"; invitationToken: string }
  | { proof: "verified-session"; invitationId: string }
)) {
  const locator = input.proof === "invite-link"
    ? input.invitationToken
    : input.invitationId;
  if (!isOrganizationInvitationId(locator)) {
    throw new OrganizationError("INVITATION_NOT_FOUND");
  }
  const [[account], [invitation]] = await db.batch([
    db
      .select({ email: users.email, emailVerified: users.emailVerified })
      .from(users)
      .where(eq(users.id, input.userId))
      .limit(1),
    db
      .select({
        id: orgInvites.id,
        tokenHash: orgInvites.tokenHash,
        acceptedAt: orgInvites.acceptedAt,
        email: orgInvites.email,
        orgId: orgInvites.orgId,
        revokedAt: orgInvites.revokedAt,
        role: orgInvites.role,
      })
      .from(orgInvites)
      .where(
        input.proof === "invite-link"
          ? invitationLinkCondition(locator)
          : eq(orgInvites.id, locator),
      )
      .limit(1),
  ]);
  if (!account || normalizeInviteEmail(account.email) !== normalizeInviteEmail(input.email)) {
    throw new OrganizationError("INVITATION_NOT_FOUND");
  }
  if (input.proof === "verified-session" && !account.emailVerified) {
    throw new OrganizationError("INVITATION_REQUIRES_LINK");
  }

  const email = normalizeInviteEmail(input.email);
  if (
    !invitation ||
    invitation.acceptedAt ||
    invitation.revokedAt ||
    !email ||
    invitation.email !== email ||
    !isOrgRole(invitation.role) ||
    invitation.role === "owner"
  ) {
    throw new OrganizationError("INVITATION_NOT_FOUND");
  }

  if (invitation.tokenHash === null && !account.emailVerified) {
    throw new OrganizationError("INVITATION_REQUIRES_LINK");
  }

  // Every write is guarded on both the invitation still being exactly what was
  // checked above (pending, same token, same role) and the recipient account
  // still matching that email (and verified status when required). A concurrent
  // accept, revoke, reissue, or account email change makes the whole batch a no-op.
  const stillPending = and(
    eq(orgInvites.id, invitation.id),
    isNull(orgInvites.acceptedAt),
    isNull(orgInvites.revokedAt),
    notExpired(),
    eq(orgInvites.email, invitation.email),
    eq(orgInvites.role, invitation.role),
    invitation.tokenHash === null
      ? isNull(orgInvites.tokenHash)
      : eq(orgInvites.tokenHash, invitation.tokenHash),
  );
  const userStillMatches = sql`exists (select 1 from ${users}
    where ${users.id} = ${input.userId}
      and lower(${users.email}) = ${invitation.email}
      ${input.proof === "verified-session" || invitation.tokenHash === null
        ? sql`and ${users.emailVerified} = 1`
        : sql``})`;
  const canAccept = and(
    sql`exists (select 1 from ${orgInvites} where ${stillPending})`,
    userStillMatches,
  );
  const now = new Date();
  const [, , accepted] = await db.batch([
    db.run(sql`
      insert into ${orgMembers} (id, org_id, user_id, role, created_at, updated_at)
      select ${crypto.randomUUID()}, ${invitation.orgId}, ${input.userId},
        ${invitation.role}, ${now.getTime()}, ${now.getTime()}
      where ${canAccept}
      on conflict (org_id, user_id) do nothing
    `),
    db
      .update(users)
      .set({
        activeOrgId: invitation.orgId,
        ...(input.proof === "invite-link" ? { emailVerified: true } : {}),
      })
      .where(and(eq(users.id, input.userId), canAccept)),
    db
      .update(orgInvites)
      .set({
        acceptedAt: now,
        acceptedByUserId: input.userId,
        updatedAt: now,
      })
      .where(and(stillPending, userStillMatches))
      .returning({ id: orgInvites.id }),
  ]);

  if (accepted.length !== 1) {
    throw new OrganizationError("INVITATION_NOT_FOUND");
  }
}

export async function switchActiveOrganization(input: {
  orgId: string;
  userId: string;
}) {
  const membershipCondition = and(
    eq(orgMembers.userId, input.userId),
    eq(orgMembers.orgId, input.orgId),
    inArray(orgMembers.role, ["owner", "admin", "agency", "member"]),
  );
  const [updated] = await db
    .update(users)
    .set({ activeOrgId: input.orgId })
    .where(
      and(
        eq(users.id, input.userId),
        sql`exists (select 1 from ${orgMembers} where ${membershipCondition})`,
      ),
    )
    .returning({ id: users.id });

  if (!updated) {
    throw new OrganizationError("MEMBERSHIP_REQUIRED");
  }
}

export async function renameOrganization(input: {
  actorUserId: string;
  name: unknown;
  orgId: string;
}) {
  const name = normalizeOrganizationName(input.name);
  const membershipQuery = db
    .select({ role: orgMembers.role })
    .from(orgMembers)
    .where(
      and(
        eq(orgMembers.orgId, input.orgId),
        eq(orgMembers.userId, input.actorUserId),
      ),
    )
    .limit(1);

  if (!name) {
    const [membership] = await membershipQuery;
    if (!membership || !isOrgRole(membership.role)) {
      throw new OrganizationError("MEMBERSHIP_REQUIRED");
    }
    requirePermission(membership.role, "organizations.rename");
    throw new OrganizationError("INVALID_NAME");
  }

  const [[membership], [updated]] = await db.batch([
    membershipQuery,
    db
      .update(orgs)
      .set({ name, updatedAt: new Date() })
      .where(
        and(
          eq(orgs.id, input.orgId),
          sql`exists (select 1 from ${orgMembers}
            where ${orgMembers.orgId} = ${input.orgId}
              and ${orgMembers.userId} = ${input.actorUserId}
              and ${inArray(orgMembers.role, rolesWithPermission("organizations.rename"))})`,
        ),
      )
      .returning({ id: orgs.id, name: orgs.name }),
  ]);

  if (!membership || !isOrgRole(membership.role)) {
    throw new OrganizationError("MEMBERSHIP_REQUIRED");
  }

  requirePermission(membership.role, "organizations.rename");

  if (!updated) throw new OrganizationError("MEMBERSHIP_REQUIRED");
  return updated;
}

export async function removeOrganizationMember(input: {
  actorUserId: string;
  membershipId: string;
  orgId?: string;
}) {
  let actorRole: OrgRole | null = null;
  let target:
    | {
        defaultOrgId: string | null;
        orgId: string;
        role: string;
        userId: string;
      }
    | undefined;

  if (input.orgId) {
    const [[actor], [foundTarget]] = await db.batch([
      db
        .select({ role: orgMembers.role })
        .from(orgMembers)
        .where(
          and(
            eq(orgMembers.orgId, input.orgId),
            eq(orgMembers.userId, input.actorUserId),
          ),
        )
        .limit(1),
      db
        .select({
          defaultOrgId: users.defaultOrgId,
          orgId: orgMembers.orgId,
          role: orgMembers.role,
          userId: orgMembers.userId,
        })
        .from(orgMembers)
        .leftJoin(users, eq(users.id, orgMembers.userId))
        .where(
          and(
            eq(orgMembers.id, input.membershipId),
            eq(orgMembers.orgId, input.orgId),
          ),
        )
        .limit(1),
    ]);

    if (!actor || !isOrgRole(actor.role)) {
      throw new OrganizationError("MEMBERSHIP_REQUIRED");
    }

    requirePermission(actor.role, "members.remove");
    actorRole = actor.role;
    target = foundTarget;
  } else {
    [target] = await db
      .select({
        defaultOrgId: users.defaultOrgId,
        orgId: orgMembers.orgId,
        role: orgMembers.role,
        userId: orgMembers.userId,
      })
      .from(orgMembers)
      .leftJoin(users, eq(users.id, orgMembers.userId))
      .where(eq(orgMembers.id, input.membershipId))
      .limit(1);
  }

  if (!target || !isOrgRole(target.role)) {
    throw new OrganizationError("MEMBERSHIP_REQUIRED");
  }

  if (!actorRole) {
    const [actor] = await db
      .select({ role: orgMembers.role })
      .from(orgMembers)
      .where(
        and(
          eq(orgMembers.orgId, target.orgId),
          eq(orgMembers.userId, input.actorUserId),
        ),
      )
      .limit(1);

    if (!actor || !isOrgRole(actor.role)) {
      throw new OrganizationError("MEMBERSHIP_REQUIRED");
    }

    requirePermission(actor.role, "members.remove");
  }

  if (target.userId === input.actorUserId) {
    throw new OrganizationError("CANNOT_REMOVE_SELF");
  }

  if (target.role === "owner") {
    throw new OrganizationError("CANNOT_REMOVE_OWNER");
  }

  // Every statement is guarded on both the target membership still existing
  // with the role checked above and the actor still holding members.remove,
  // so a concurrent promotion to owner, actor removal/demotion, or second
  // removal turns the whole batch into a no-op. The delete runs last and reports.
  const { currentActor, ended } = await endMembership({
    actorUserId: input.actorUserId,
    membershipId: input.membershipId,
    onlyIf: actorHoldsPermission({ ...input, orgId: target.orgId }, "members.remove"),
    target,
  });

  if (!currentActor || !isOrgRole(currentActor.role)) {
    throw new OrganizationError("MEMBERSHIP_REQUIRED");
  }
  requirePermission(currentActor.role, "members.remove");

  if (!ended) {
    throw new OrganizationError("MEMBERSHIP_REQUIRED");
  }
}

function actorHoldsPermission(
  input: { actorUserId: string; orgId: string },
  permission: OrgPermission,
): SQL {
  return sql`exists (select 1 from ${orgMembers}
    where ${orgMembers.orgId} = ${input.orgId}
      and ${orgMembers.userId} = ${input.actorUserId}
      and ${inArray(orgMembers.role, rolesWithPermission(permission))})`;
}

function memberRoleQuery(orgId: string, userId: string) {
  return db
    .select({ role: orgMembers.role })
    .from(orgMembers)
    .where(and(eq(orgMembers.orgId, orgId), eq(orgMembers.userId, userId)))
    .limit(1);
}

/** Take a membership away, with all that acts for it, if it still has the role that was read. */
async function endMembership(input: {
  actorUserId: string;
  membershipId: string;
  onlyIf?: SQL;
  target: { defaultOrgId: string | null; orgId: string; role: string; userId: string };
}) {
  const { target } = input;
  const fallbackActiveOrgId =
    target.defaultOrgId && target.defaultOrgId !== target.orgId ? target.defaultOrgId : null;
  const removable = and(
    eq(orgMembers.id, input.membershipId),
    eq(orgMembers.orgId, target.orgId),
    eq(orgMembers.userId, target.userId),
    eq(orgMembers.role, target.role),
  );
  const stillMemberAndAuthorized = and(
    sql`exists (select 1 from ${orgMembers} where ${removable})`,
    input.onlyIf,
  )!;
  const now = new Date();
  const [[currentActor], , , , , removed] = await db.batch([
    memberRoleQuery(target.orgId, input.actorUserId),
    // Keys act for their creator; a removed member's keys must stop working.
    ...revokeMemberApiKeysStatements({
      actorUserId: input.actorUserId,
      now,
      onlyIf: stillMemberAndAuthorized,
      orgId: target.orgId,
      userId: target.userId,
    }),
    // So must their open invitations, or an admin could invite a second address
    // of their own and return as one.
    db
      .update(orgInvites)
      .set({ revokedAt: now, updatedAt: now })
      .where(
        and(
          eq(orgInvites.orgId, target.orgId),
          eq(orgInvites.invitedByUserId, target.userId),
          isNull(orgInvites.acceptedAt),
          isNull(orgInvites.revokedAt),
          stillMemberAndAuthorized,
        ),
      ),
    db
      .update(users)
      .set({ activeOrgId: fallbackActiveOrgId })
      .where(
        and(
          eq(users.id, target.userId),
          eq(users.activeOrgId, target.orgId),
          stillMemberAndAuthorized,
        ),
      ),
    db
      .delete(orgMembers)
      .where(and(removable, input.onlyIf))
      .returning({ id: orgMembers.id }),
  ]);
  return { currentActor, ended: removed.length === 1 };
}

/**
 * Give somebody another role. Only owners can, and never to themselves, so an
 * organisation always keeps one. To hand it over, an owner makes somebody else an
 * owner too, who can then change the first one's role.
 */
export async function changeOrganizationMemberRole(input: {
  actorUserId: string;
  membershipId: string;
  orgId: string;
  role: unknown;
}): Promise<void> {
  const [[actor], [target]] = await db.batch([
    memberRoleQuery(input.orgId, input.actorUserId),
    db
      .select({ role: orgMembers.role, userId: orgMembers.userId })
      .from(orgMembers)
      .where(and(eq(orgMembers.id, input.membershipId), eq(orgMembers.orgId, input.orgId)))
      .limit(1),
  ]);
  if (!actor || !isOrgRole(actor.role)) throw new OrganizationError("MEMBERSHIP_REQUIRED");
  // Who may remove somebody may also decide what they can do.
  requirePermission(actor.role, "members.remove");
  if (!target) throw new OrganizationError("MEMBERSHIP_REQUIRED");
  if (target.userId === input.actorUserId) throw new OrganizationError("CANNOT_CHANGE_OWN_ROLE");
  if (!isOrgRole(input.role)) throw new OrganizationError("INVALID_ROLE");
  const { role } = input;
  if (role === target.role) return;

  const now = new Date();
  const unchanged = and(
    eq(orgMembers.id, input.membershipId),
    eq(orgMembers.orgId, input.orgId),
    eq(orgMembers.role, target.role),
  );
  const authorized = actorHoldsPermission(input, "members.remove");
  const [[currentActor], , changed] = await db.batch([
    memberRoleQuery(input.orgId, input.actorUserId),
    // Whoever may no longer invite could otherwise return through an invitation
    // they sent to a second address of their own.
    db
      .update(orgInvites)
      .set({ revokedAt: now, updatedAt: now })
      .where(
        and(
          eq(orgInvites.orgId, input.orgId),
          eq(orgInvites.invitedByUserId, target.userId),
          isNull(orgInvites.acceptedAt),
          isNull(orgInvites.revokedAt),
          can(role, "members.invite") ? sql`0` : undefined,
          sql`exists (select 1 from ${orgMembers} where ${unchanged})`,
          authorized,
        ),
      ),
    db
      .update(orgMembers)
      .set({ role, updatedAt: now })
      .where(and(unchanged, authorized))
      .returning({ id: orgMembers.id }),
  ]);
  if (!currentActor || !isOrgRole(currentActor.role)) {
    throw new OrganizationError("MEMBERSHIP_REQUIRED");
  }
  requirePermission(currentActor.role, "members.remove");
  if (changed.length !== 1) throw new OrganizationError("MEMBERSHIP_REQUIRED");
}

/** Leave an organisation. An owner cannot, so that it is never without one. */
export async function leaveOrganization(input: { actorUserId: string; orgId: string }): Promise<void> {
  const [membership] = await db
    .select({
      defaultOrgId: users.defaultOrgId,
      id: orgMembers.id,
      orgId: orgMembers.orgId,
      role: orgMembers.role,
      userId: orgMembers.userId,
    })
    .from(orgMembers)
    .innerJoin(users, eq(users.id, orgMembers.userId))
    .where(and(eq(orgMembers.orgId, input.orgId), eq(orgMembers.userId, input.actorUserId)))
    .limit(1);
  if (!membership) throw new OrganizationError("MEMBERSHIP_REQUIRED");
  if (membership.role === "owner") throw new OrganizationError("OWNER_CANNOT_LEAVE");
  const { ended } = await endMembership({
    actorUserId: input.actorUserId,
    membershipId: membership.id,
    target: membership,
  });
  // Their role has changed this very moment, perhaps to owner.
  if (!ended) throw new OrganizationError("MEMBERSHIP_REQUIRED");
}
