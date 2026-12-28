import { signUp } from "./support/console";
import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { eq } from "drizzle-orm";
import type { LocalDatabase } from "../src/db/local";
import { orgInvites, orgMembers } from "../src/db/schema";
import { installD1TestDatabase } from "./d1-test-helpers";

const {
  acceptOrganizationInvitation,
  canCreateAccountForEmail,
  findOrganizationInvitationForLink,
  inviteOrganizationMember,
  listOrganizationInvitations,
  listPendingInvitationsForUser,
} = await import("../src/lib/organizations");

const DAY = 86_400_000;
const signUpBefore = process.env.PAPERBOY_PUBLIC_SIGNUP_ENABLED;
const sent = Date.now();
let local: LocalDatabase;
let owner: Awaited<ReturnType<typeof signUp>>;
let guest: Awaited<ReturnType<typeof signUp>>;
let token: string;
const invite = async () => {
  const { invitationToken } = await inviteOrganizationMember({
    actorUserId: owner.id,
    email: guest.email,
    orgId: owner.orgId,
    role: "admin",
  });
  return invitationToken;
};
beforeEach(async () => {
  local = installD1TestDatabase();
  owner = await signUp("Owner");
  guest = await signUp("Guest");
  setSystemTime(new Date(sent));
  token = await invite();
  process.env.PAPERBOY_PUBLIC_SIGNUP_ENABLED = "false";
});
afterEach(() => {
  process.env.PAPERBOY_PUBLIC_SIGNUP_ENABLED = signUpBefore;
  setSystemTime();
  local.close();
});

const accept = (invitationToken: string) =>
  acceptOrganizationInvitation({ email: guest.email, invitationToken, proof: "invite-link", userId: guest.id }).then(
    () => "joined",
    (error: { code: string }) => error.code,
  );
/** Everything an invitation opens, at this moment. */
const opens = async (link: string) => ({
  account: await canCreateAccountForEmail(guest.email, link),
  expired: (await findOrganizationInvitationForLink(link))!.expired,
  offered: (await listPendingInvitationsForUser(guest.email)).length === 1,
});

test("an invitation works for 30 days, and then for nothing", async () => {
  setSystemTime(new Date(sent + 30 * DAY - 1_000));
  expect(await opens(token)).toEqual({ account: true, expired: false, offered: true });
  setSystemTime(new Date(sent + 30 * DAY));
  expect(await opens(token)).toEqual({ account: false, expired: true, offered: false });
  expect(await accept(token)).toBe("INVITATION_NOT_FOUND");
  expect(await local.db.select().from(orgMembers).where(eq(orgMembers.userId, guest.id))).toHaveLength(1);
  // The organisation still sees it, and when it ran out.
  const [listed] = await listOrganizationInvitations(owner.orgId);
  expect(listed!.expiresAt).toEqual(new Date(sent + 30 * DAY));
});

test("sending it again starts the 30 days afresh, with a new link", async () => {
  setSystemTime(new Date(sent + 40 * DAY));
  const again = await invite();
  // Versions before this one left `created_at` as it was.
  await local.db.update(orgInvites).set({ createdAt: new Date(sent), updatedAt: new Date() });
  expect(await findOrganizationInvitationForLink(token)).toBeNull();
  setSystemTime(new Date(sent + 69 * DAY));
  expect(await opens(again)).toEqual({ account: true, expired: false, offered: true });
  expect(await accept(again)).toBe("joined");
  setSystemTime(new Date(sent + 400 * DAY));
  // One that was accepted has not expired: the page says that it was used.
  expect((await findOrganizationInvitationForLink(again))!.expired).toBe(false);
});
