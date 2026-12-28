import { answer, form, signInAs, signUp, type ConsoleUser } from "./support/console";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { and, eq } from "drizzle-orm";
import type { LocalDatabase } from "../src/db/local";
import { orgMembers } from "../src/db/schema";
import { installD1TestDatabase } from "./d1-test-helpers";

const { getActiveOrganizationContext } = await import("../src/lib/organizations");

let local: LocalDatabase;
let ann: ConsoleUser;
let bob: ConsoleUser;
beforeEach(async () => {
  local = installD1TestDatabase();
  ann = await signUp("Ann");
  bob = await signUp("Bob");
  await local.db.insert(orgMembers).values({ orgId: ann.orgId, role: "member", userId: bob.id });
});
afterEach(() => {
  signInAs(null);
  local.close();
});

const actions = () => import("../src/app/app/organization/actions");
const membership = async (user: ConsoleUser) =>
  (
    await local.db
      .select()
      .from(orgMembers)
      .where(and(eq(orgMembers.orgId, ann.orgId), eq(orgMembers.userId, user.id)))
  )[0];
/** Everybody works in Ann's organisation. */
async function as(user: ConsoleUser) {
  signInAs(user);
  const { switchOrganizationAction } = await actions();
  await answer(() => switchOrganizationAction(form({ orgId: ann.orgId })));
}
const changeRole = async (user: ConsoleUser, role: string) => {
  const { changeMemberRoleAction } = await actions();
  const membershipId = (await membership(user))!.id;
  return answer(() => changeMemberRoleAction(form({ membershipId, role })));
};
const leave = async () => {
  const { leaveOrganizationAction } = await actions();
  return answer(() => leaveOrganizationAction(form({ orgId: ann.orgId })));
};

test("an organisation can be handed over, and its first owner can leave it", async () => {
  await as(ann);
  expect(await leave()).toBe("/app/organization?error=owner_cannot_leave");
  expect(await changeRole(ann, "member")).toBe("/app/organization?error=cannot_change_own_role");
  expect(await changeRole(bob, "king")).toBe("/app/organization?error=invalid_role");
  await as(bob);
  expect(await changeRole(ann, "member")).toBe("/app/organization?error=forbidden");
  await as(ann);
  expect(await changeRole(bob, "owner")).toBe("/app/organization?saved=role");
  await as(bob);
  expect(await changeRole(ann, "admin")).toBe("/app/organization?saved=role");
  expect((await membership(ann))!.role).toBe("admin");

  await as(ann);
  expect(await leave()).toBe("/app/organization?saved=left");
  expect(await membership(ann)).toBeUndefined();
  // It was the only one Ann had, so Ann gets a new, empty one.
  const next = await getActiveOrganizationContext(ann.id);
  expect(next.role).toBe("owner");
  expect([ann.orgId, bob.orgId]).not.toContain(next.id);
});

test("somebody who leaves is back in their own organisation", async () => {
  await as(bob);
  expect(await leave()).toBe("/app/organization?saved=left");
  expect((await getActiveOrganizationContext(bob.id)).id).toBe(bob.orgId);
  // The page was still open in another tab.
  expect(await leave()).toBe("/app/organization?error=membership_required");
});
