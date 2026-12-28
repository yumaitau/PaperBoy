import "./support/d1-test-env";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { Database as SqliteDatabase } from "bun:sqlite";
import { and, eq, isNull } from "drizzle-orm";
import { createDatabase, setDatabase } from "../src/db/index";
import { applyLocalMigrations } from "../src/db/local";
import { apiKeys, audiences, orgInvites, orgMembers, orgs, users } from "../src/db/schema";
import { authenticateApiKey, createApiKey, deleteApiKey, revokeApiKey, updateApiKey } from "../src/lib/api-keys";
import { createAudience } from "../src/lib/audiences";
import {
  acceptOrganizationInvitation,
  changeOrganizationMemberRole,
  inviteOrganizationMember,
  leaveOrganization,
  removeOrganizationMember,
  revokeOrganizationInvitation,
} from "../src/lib/organizations";
import { everyOverlap, runOverlapping, watchedBinding } from "./support/overlap";

/** Invitations, removals, and API keys that overlap. See support/overlap.ts. */
let world: Awaited<ReturnType<typeof buildWorld>>;
let sqlite: SqliteDatabase;
function open(next: SqliteDatabase) {
  sqlite = next;
  sqlite.exec("pragma foreign_keys = on");
  const db = createDatabase(watchedBinding(sqlite) as never);
  setDatabase(db);
  return db;
}

async function buildWorld() {
  const empty = new SqliteDatabase(":memory:", { strict: true });
  applyLocalMigrations(empty);
  const db = open(empty);
  const orgId = crypto.randomUUID();
  await db.insert(orgs).values({ id: orgId, name: "Overlaps" });
  await db
    .insert(users)
    .values(["owner", "ann", "eve"].map((id) => ({ email: `${id}@example.net`, emailVerified: true, id, name: id })));
  await db.insert(orgMembers).values([
    { orgId, role: "owner", userId: "owner" },
    { orgId, role: "admin", userId: "ann" },
  ]);
  const [membership] = await db.select().from(orgMembers).where(eq(orgMembers.userId, "ann"));
  const invited = await inviteOrganizationMember({ actorUserId: "ann", email: "eve@example.net", orgId, role: "member" });
  const key = await createApiKey({ actorUserId: "ann", environment: "live", name: "Ann's", orgId });
  return {
    invitationId: invited.invitation.id,
    keyId: key.id,
    membershipId: membership!.id,
    orgId,
    rawKey: key.rawKey,
    snapshot: sqlite.serialize(),
    token: invited.invitationToken,
  };
}

const asOwner = () => ({ actorUserId: "owner", orgId: world.orgId });
const asAnn = () => ({ actorUserId: "ann", orgId: world.orgId });
const callWithKey = async (name: string) => {
  const principal = await authenticateApiKey(world.rawKey);
  if (!principal) throw Object.assign(new Error("refused"), { code: "KEY_REFUSED" });
  await createAudience({ actorUserId: principal.actorUserId!, orgId: principal.orgId, payload: { name } });
};
const steps: Record<string, () => Promise<unknown>> = {
  "accept by link": () =>
    acceptOrganizationInvitation({ email: "eve@example.net", invitationToken: world.token, proof: "invite-link", userId: "eve" }),
  "accept in the console": () =>
    acceptOrganizationInvitation({ email: "eve@example.net", invitationId: world.invitationId, proof: "verified-session", userId: "eve" }),
  "ann invites": () => inviteOrganizationMember({ ...asAnn(), email: "fay@example.net", role: "member" }),
  "ann leaves": () => leaveOrganization(asAnn()),
  "ann makes a key": () => createApiKey({ ...asAnn(), environment: "live", name: "Another" }),
  "ann makes an audience": () => createAudience({ ...asAnn(), payload: { name: "By Ann" } }),
  "delete the key": () => deleteApiKey({ ...asOwner(), apiKeyId: world.keyId }),
  "invite again": () => inviteOrganizationMember({ ...asOwner(), email: "eve@example.net", role: "admin" }),
  "make ann a member": () =>
    changeOrganizationMemberRole({ ...asOwner(), membershipId: world.membershipId, role: "member" }),
  "make ann an owner": () =>
    changeOrganizationMemberRole({ ...asOwner(), membershipId: world.membershipId, role: "owner" }),
  "narrow the key": () => updateApiKey({ ...asOwner(), apiKeyId: world.keyId, scopes: ["messages.read"] }),
  "remove ann": () => removeOrganizationMember({ ...asOwner(), membershipId: world.membershipId }),
  "revoke the key": () => revokeApiKey({ ...asOwner(), apiKeyId: world.keyId }),
  "use the key": () => callWithKey("By key"),
  "withdraw": () => revokeOrganizationInvitation({ ...asOwner(), invitationId: world.invitationId }),
};

beforeAll(async () => {
  world = await buildWorld();
});
afterAll(() => sqlite.close());

async function overlap(first: string, second: string, at: number) {
  sqlite.close();
  const db = open(SqliteDatabase.deserialize(world.snapshot, { strict: true } as never));
  const result = await runOverlapping(steps[first], steps[second], at);
  const done = { [first]: result.first, [second]: result.second ?? null };
  const succeeded = (step: string) => step in done && done[step] === null;
  const problems: string[] = [];
  const members = new Map((await db.select().from(orgMembers)).map(({ role, userId }) => [userId, role]));
  const liveKeys = await db.select().from(apiKeys).where(and(isNull(apiKeys.revokedAt), isNull(apiKeys.deletedAt)));
  const invitations = await db
    .select()
    .from(orgInvites)
    .where(and(isNull(orgInvites.acceptedAt), isNull(orgInvites.revokedAt)));
  if (members.get("owner") !== "owner") problems.push("the owner lost the organisation");
  const gone = succeeded("remove ann") || succeeded("ann leaves");
  if (gone) {
    if (members.has("ann")) problems.push("ann is still a member");
    if (liveKeys.some(({ createdByUserId }) => createdByUserId === "ann")) problems.push("a key of ann's still works");
    if (invitations.some(({ invitedByUserId }) => invitedByUserId === "ann")) problems.push("an invitation of ann's is still open");
    const later = await runOverlapping(() => callWithKey("Later"), async () => {}, 0);
    if (later.first === null) problems.push("ann's key was used after ann was removed");
  } else if (!members.has("ann")) problems.push("ann was removed, but nobody was told");
  if (succeeded("make ann a member") && !("make ann an owner" in done) && !gone) {
    if (members.get("ann") !== "member") problems.push("ann kept the old role");
    if (invitations.some(({ invitedByUserId }) => invitedByUserId === "ann")) problems.push("ann's invitation is still open");
  }
  if (succeeded("withdraw") && members.has("eve")) problems.push("eve joined with a withdrawn invitation");
  const accepted = succeeded("accept by link") || succeeded("accept in the console");
  if (accepted !== members.has("eve")) problems.push("what eve was told about joining is wrong");
  if (accepted && !["admin", "member"].includes(members.get("eve")!)) problems.push("eve has a role nobody gave");
  if (accepted && !succeeded("invite again") && members.get("eve") !== "member") problems.push("eve has the wrong role");
  if ((succeeded("revoke the key") || succeeded("delete the key")) && liveKeys.some(({ id }) => id === world.keyId)) {
    problems.push("a revoked key is live again");
  }
  const made = new Set((await db.select().from(audiences)).map(({ name }) => name));
  for (const [step, name] of [["ann makes an audience", "By Ann"], ["use the key", "By key"]] as const) {
    if (step in done && succeeded(step) !== made.has(name)) problems.push(`what ${step} was told is wrong`);
  }
  return { calls: result.calls, done, problems, ran: result.second !== undefined };
}

test("access follows from membership, an open invitation, and a live key also when steps overlap", async () => {
  const twice = ["accept by link", "accept in the console", "ann makes a key", "remove ann", "revoke the key", "delete the key"];
  expect(
    await everyOverlap(Object.keys(steps), (first, second) => first !== second || twice.includes(first), overlap),
  ).toEqual([]);
}, 600_000);

test("two owners who take each other's role at once leave one owner", async () => {
  for (let at = 0; at < 6; at += 1) {
    sqlite.close();
    const db = open(SqliteDatabase.deserialize(world.snapshot, { strict: true } as never));
    await db.update(orgMembers).set({ role: "owner" }).where(eq(orgMembers.userId, "ann"));
    const [owner] = await db.select().from(orgMembers).where(eq(orgMembers.userId, "owner"));
    const demote = (actorUserId: string, membershipId: string) => () =>
      changeOrganizationMemberRole({ actorUserId, membershipId, orgId: world.orgId, role: "member" });
    const { first, second } = await runOverlapping(demote("owner", world.membershipId), demote("ann", owner!.id), at);
    const roles = (await db.select().from(orgMembers)).map(({ role }) => role);
    expect(roles.filter((role) => role === "owner")).toHaveLength(1);
    expect([first, second].filter((refusal) => refusal === null)).toHaveLength(1);
  }
});
