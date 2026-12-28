import { afterEach, beforeEach, expect, test } from "bun:test";
import type { LocalDatabase } from "../src/db/local";
import { createAudience, createContact, getActiveAudienceContacts } from "../src/lib/audiences";
import {
  createTopLevelContact,
  listTopLevelContacts,
  updateTopLevelContact,
} from "../src/lib/segments";
import { createSuppression } from "../src/lib/suppressions";
import { installD1TestDatabase, seedOrgUsers } from "./d1-test-helpers";

const ADA = "ada@example.net";
let local: LocalDatabase;
let actor: { actorUserId: string; orgId: string };
let audiences: string[];
beforeEach(async () => {
  local = installD1TestDatabase();
  actor = { actorUserId: crypto.randomUUID(), orgId: crypto.randomUUID() };
  const otherOrgId = crypto.randomUUID();
  await seedOrgUsers(local, {
    members: [actor.orgId, otherOrgId].map((orgId) => ({
      orgId,
      role: "admin",
      userId: actor.actorUserId,
    })),
    orgs: [actor.orgId, otherOrgId],
  });
  audiences = [];
  // Ada is in two audiences here, and in one of another organisation. So is Grace.
  for (const [orgId, name] of [[actor.orgId, "News"], [actor.orgId, "Offers"], [otherOrgId, "News"]]) {
    const scope = { actorUserId: actor.actorUserId, orgId: orgId! };
    const { id: audienceId } = await createAudience({ ...scope, payload: { name } });
    for (const email of [ADA, "grace@example.net"]) {
      await createContact({ ...scope, audienceId, payload: { email } });
    }
    audiences.push(audienceId);
  }
  otherOrg = otherOrgId;
});
let otherOrg: string;
afterEach(() => local.close());

/** Whether each audience would mail Ada. Grace always has to be there. */
async function wouldMailAda(): Promise<boolean[]> {
  const lists = await Promise.all(
    audiences.map((audienceId, index) =>
      getActiveAudienceContacts({ audienceId, orgId: index === 2 ? otherOrg : actor.orgId }),
    ),
  );
  return lists.map((list) => {
    expect(list.map(({ email }) => email)).toContain("grace@example.net");
    return list.some(({ email }) => email === ADA);
  });
}
const set = (contactId: string, payload: object) =>
  updateTopLevelContact({ ...actor, contactId, payload });

test("opting somebody out by address stops every audience of the organisation", async () => {
  expect(await wouldMailAda()).toEqual([true, true, true]);
  await set("ADA@example.net", { unsubscribed: true });
  expect(await wouldMailAda()).toEqual([false, false, true]);
  // And back, as it is one setting to whoever made it.
  await set(ADA, { unsubscribed: false });
  expect(await wouldMailAda()).toEqual([true, true, true]);
  // A change of something else says nothing about it.
  await set(ADA, { unsubscribed: true });
  await set(ADA, { first_name: "Ada" });
  expect(await wouldMailAda()).toEqual([false, false, true]);
});

test("a change of address at the same time does not leave a copy behind", async () => {
  await set(ADA, { email: "lovelace@example.net", unsubscribed: true });
  expect(await wouldMailAda()).toEqual([false, false, true]);
});

test("by the ID of one audience's copy, only that audience is meant", async () => {
  const copy = (await listTopLevelContacts(actor)).find(
    ({ audienceId, email }) => email === ADA && audienceId === audiences[1],
  )!;
  await set(copy.id, { unsubscribed: true });
  expect(await wouldMailAda()).toEqual([true, false, true]);

  // A contact of the organisation's own decides for every audience, and leaves
  // the copies as they are.
  await createTopLevelContact({ ...actor, payload: { email: ADA } });
  await set(ADA, { unsubscribed: true });
  expect(await wouldMailAda()).toEqual([false, false, true]);
  await set(ADA, { unsubscribed: false });
  expect(await wouldMailAda()).toEqual([true, false, true]);
});

test("nobody who used an unsubscribe link is subscribed again this way", async () => {
  await createSuppression({ ...actor, payload: { email: ADA, reason: "unsubscribed" } });
  await set(ADA, { unsubscribed: false });
  const copies = (await listTopLevelContacts(actor)).filter(({ email }) => email === ADA);
  expect(copies.map(({ unsubscribedAt }) => unsubscribedAt === null)).toEqual([false, false]);
});
