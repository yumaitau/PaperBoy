import "./support/d1-test-env";
import { expect, setDefaultTimeout, test } from "bun:test";
import { and, eq } from "drizzle-orm";
import { installTestDatabase } from "../src/db/local";
import { orgMembers, orgs, users } from "../src/db/schema";
import {
  authenticateApiKey,
  createApiKey,
  revokeApiKey,
  updateApiKey,
} from "../src/lib/api-keys";
import { createAudience } from "../src/lib/audiences";
import {
  requireKeyScope,
  rolesWithPermission,
  type OrgPermission,
  type OrgRole,
} from "../src/lib/authorization";
import {
  acceptOrganizationInvitation,
  inviteOrganizationMember,
  changeOrganizationMemberRole,
  leaveOrganization,
  removeOrganizationMember,
  revokeOrganizationInvitation,
} from "../src/lib/organizations";

/**
 * Long random histories of invitations, removals, and API keys, checked against
 * a few plain rules. `happened` counts what truly took place: a rule that never
 * met its case would hold whatever the code did. PAPERBOY_HISTORIES raises the
 * number and PAPERBOY_HISTORY_SEED changes them.
 */
setDefaultTimeout(300_000);
const HISTORIES = Number(process.env.PAPERBOY_HISTORIES ?? 120);
let state = Number(process.env.PAPERBOY_HISTORY_SEED ?? 1) >>> 0;

/** mulberry32: small, repeatable, and without patterns between nearby picks. */
function random(below: number): number {
  state = (state + 0x6d2b79f5) >>> 0;
  let mixed = Math.imul(state ^ (state >>> 15), state | 1);
  mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
  return Math.floor((((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32) * below);
}
const pick = <T>(choices: readonly T[]): T => choices[random(choices.length)]!;

type Invitation = {
  email: string;
  id: string;
  open: boolean;
  role: string;
  sentBy: string;
  token: string;
};
type Key = { dead: boolean; id: string; madeBy: string; raw: string };

const STEPS = [
  "invite", "invite", "accept", "accept", "accept", "withdraw", "remove", "remove",
  "change role", "change role", "change role", "leave",
  "make key", "make key", "use key", "use key", "revoke key", "narrow key",
] as const;

/** Whether an action was allowed; anything but a proper refusal is a fault. */
async function allowed(action: () => Promise<unknown>): Promise<boolean> {
  try {
    await action();
    return true;
  } catch (error) {
    if (!(error instanceof Error && "code" in error)) throw error;
    return false;
  }
}

test("whatever happens, access follows from membership, an open invitation, and a live key", async () => {
  const happened = { deadInvitationTried: 0, deadKeyTried: 0, demoted: 0, joined: 0, keyUsed: 0, left: 0, removed: 0 };

  for (let run = 0; run < HISTORIES; run += 1) {
    const local = installTestDatabase();
    const orgId = crypto.randomUUID();
    const people = ["owner", "ann", "bob", "cat", "dan"].map((name) => ({
      email: `${name}@example.net`,
      emailVerified: random(2) === 0,
      id: name,
      name,
    }));
    await local.db.insert(orgs).values({ id: orgId, name: "Histories" });
    await local.db.insert(users).values(people);
    await local.db.insert(orgMembers).values([
      { orgId, role: "owner", userId: "owner" },
      { orgId, role: "admin", userId: "ann" },
    ]);
    const members = async (): Promise<Record<string, OrgRole>> =>
      Object.fromEntries(
        (await local.db.select().from(orgMembers)).map(({ role, userId }) => [userId, role as OrgRole]),
      );
    const may = (role: OrgRole | undefined, permission: OrgPermission) =>
      role !== undefined && rolesWithPermission(permission).includes(role);

    const history: string[] = [];
    const invitations: Invitation[] = [];
    const keys: Key[] = [];
    for (let step = 0; step < 10 + random(30); step += 1) {
      const before = await members();
      const name = pick(STEPS);
      // Mostly people who belong, sometimes somebody who does not.
      let actor = random(4) ? pick(Object.keys(before)) : pick(people).id;
      const invitation = invitations.length ? pick(invitations) : null;
      const key = keys.length ? pick(keys) : null;
      if (name === "accept" && invitation && random(4)) actor = invitation.email.split("@")[0]!;
      if (name === "change role" && random(5)) {
        actor = pick(Object.keys(before).filter((id) => before[id] === "owner"));
      }
      const role = before[actor];
      history.push(`${actor}: ${name}`);
      const rule = (broken: string) => `${broken} after ${history.join(", ")}`;

      switch (name) {
        case "invite": {
          const invited = { email: pick(people).email, role: pick(["admin", "agency", "member"]) };
          const done = await allowed(async () => {
            const sent = await inviteOrganizationMember({ actorUserId: actor, orgId, ...invited });
            for (const earlier of invitations) if (earlier.email === invited.email) earlier.open = false;
            invitations.push({
              ...invited,
              id: sent.invitation.id,
              open: true,
              sentBy: actor,
              token: sent.invitationToken,
            });
          });
          if (done) expect(may(role, "members.invite"), rule("invited without permission")).toBe(true);
          break;
        }
        case "accept": {
          if (!invitation) break;
          const byLink = random(3) > 0;
          const account = { email: people.find(({ id }) => id === actor)!.email, userId: actor };
          const done = await allowed(() =>
            acceptOrganizationInvitation(
              byLink
                ? { ...account, invitationToken: invitation.token, proof: "invite-link" }
                : { ...account, invitationId: invitation.id, proof: "verified-session" },
            ),
          );
          // An ID stays the same when the invitation is sent again; a link does not.
          const live = byLink
            ? invitation.open && invitation
            : invitations.find(({ id, open }) => open && id === invitation.id);
          if (!live) happened.deadInvitationTried += 1;
          if (!done) break;
          expect(Boolean(live), rule("a dead invitation worked")).toBe(true);
          expect(invitation.email, rule("somebody else's invitation worked")).toBe(account.email);
          expect((await members())[actor], rule("joined with another role")).toBe(
            role ?? ((live as Invitation).role as OrgRole),
          );
          (live as Invitation).open = false;
          if (!role) happened.joined += 1;
          break;
        }
        case "withdraw": {
          if (!invitation) break;
          const done = await allowed(() =>
            revokeOrganizationInvitation({ actorUserId: actor, invitationId: invitation.id, orgId }),
          );
          if (!done) break;
          expect(may(role, "members.invite"), rule("withdrew without permission")).toBe(true);
          for (const one of invitations) if (one.id === invitation.id) one.open = false;
          break;
        }
        case "remove": {
          const target = pick(Object.keys(before));
          const [membership] = await local.db
            .select({ id: orgMembers.id })
            .from(orgMembers)
            .where(and(eq(orgMembers.orgId, orgId), eq(orgMembers.userId, target)));
          const done = await allowed(() =>
            removeOrganizationMember({ actorUserId: actor, membershipId: membership!.id, orgId }),
          );
          if (!done) break;
          expect(may(role, "members.remove"), rule("removed without permission")).toBe(true);
          for (const one of keys) if (one.madeBy === target) one.dead = true;
          for (const one of invitations) if (one.sentBy === target) one.open = false;
          happened.removed += 1;
          break;
        }
        case "change role": {
          const target = pick(Object.keys(before));
          const wanted = pick(["owner", "owner", "admin", "agency", "member"] as const);
          const [membership] = await local.db
            .select({ id: orgMembers.id })
            .from(orgMembers)
            .where(and(eq(orgMembers.orgId, orgId), eq(orgMembers.userId, target)));
          const done = await allowed(() =>
            changeOrganizationMemberRole({ actorUserId: actor, membershipId: membership!.id, orgId, role: wanted }),
          );
          expect(done, rule(`making ${target} ${wanted}`)).toBe(role === "owner" && target !== actor);
          if (!done) break;
          expect((await members())[target], rule("got another role")).toBe(wanted);
          if (!may(wanted, "members.invite")) {
            for (const one of invitations) if (one.sentBy === target && before[target] !== wanted) one.open = false;
          }
          if (before[target] === "owner" && wanted !== "owner") happened.demoted += 1;
          break;
        }
        case "leave": {
          const done = await allowed(() => leaveOrganization({ actorUserId: actor, orgId }));
          expect(done, rule("leaving")).toBe(role !== undefined && role !== "owner");
          if (!done) break;
          for (const one of keys) if (one.madeBy === actor) one.dead = true;
          for (const one of invitations) if (one.sentBy === actor) one.open = false;
          happened.left += 1;
          break;
        }
        case "make key": {
          const done = await allowed(async () => {
            const made = await createApiKey({
              actorUserId: actor,
              environment: pick(["live", "test"]),
              name: "History",
              orgId,
            });
            keys.push({ dead: false, id: made.id, madeBy: actor, raw: made.rawKey });
          });
          if (done) expect(may(role, "apiKeys.create"), rule("made a key without permission")).toBe(true);
          break;
        }
        case "revoke key":
        case "narrow key": {
          if (!key) break;
          const change = { actorUserId: actor, apiKeyId: key.id, orgId };
          const revoke = name === "revoke key";
          const done = await allowed(() =>
            revoke ? revokeApiKey(change) : updateApiKey({ ...change, scopes: ["messages.read"] }),
          );
          if (!done) break;
          const permission = revoke ? "apiKeys.revoke" : "apiKeys.update";
          expect(may(role, permission), rule(`${name} without permission`)).toBe(true);
          if (revoke) key.dead = true;
          break;
        }
        case "use key": {
          if (!key) break;
          const principal = await authenticateApiKey(key.raw);
          expect(principal === null, rule(key.dead ? "a dead key worked" : "a live key failed")).toBe(key.dead);
          if (!principal) {
            happened.deadKeyTried += 1;
            break;
          }
          happened.keyUsed += 1;
          const done = await allowed(async () => {
            requireKeyScope(principal.scopes, "audiences.manage");
            await createAudience({
              actorUserId: principal.actorUserId!,
              orgId: principal.orgId,
              payload: { name: crypto.randomUUID() },
            });
          });
          if (done) {
            expect(may(before[key.madeBy], "audiences.manage"), rule("a key outranked its maker")).toBe(true);
          }
        }
      }

      const after = await members();
      expect(Object.values(after), rule("nobody owns the organisation")).toContain("owner");
      if (name !== "accept") {
        const joined = Object.keys(after).filter((id) => !(id in before));
        expect(joined, rule("joined without an invitation")).toEqual([]);
      }
    }
    local.close();
  }

  for (const [event, times] of Object.entries(happened)) expect(times, event).toBeGreaterThan(10);
});
