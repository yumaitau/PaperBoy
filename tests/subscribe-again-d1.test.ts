/** Somebody who opted out, and later asks for mail again. */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import type { LocalDatabase } from "../src/db/local";
import { contacts } from "../src/db/schema";
import { createAudience, createContact, resubscribeContact } from "../src/lib/audiences";
import { AuthorizationError } from "../src/lib/authorization";
import { createBroadcast } from "../src/lib/broadcasts";
import { createTopLevelContact } from "../src/lib/segments";
import { deleteSuppression, listSuppressions } from "../src/lib/suppressions";
import { createTemplate, publishTemplate } from "../src/lib/templates";
import { unsubscribe } from "../src/lib/unsubscribe";
import { createUnsubscribeToken } from "../src/lib/unsubscribe-core";
import { installD1TestDatabase, leaseHonouringQueue, seedOrgUsers } from "./d1-test-helpers";

let local: LocalDatabase;
let templateId: string;
const key = Buffer.alloc(32, 7);
const orgId = crypto.randomUUID();
const otherOrgId = crypto.randomUUID();
const actorUserId = crypto.randomUUID();
const memberId = crypto.randomUUID();
const actor = { actorUserId, orgId };
const email = "ann@example.net";

beforeEach(async () => {
  local = installD1TestDatabase();
  await seedOrgUsers(local, {
    members: [
      { orgId, role: "admin", userId: actorUserId },
      { orgId: otherOrgId, role: "admin", userId: actorUserId },
      { orgId, role: "member", userId: memberId },
    ],
    orgs: [orgId, otherOrgId],
  });
  templateId = (await createTemplate({ ...actor, payload: { name: "Weekly", subject: "Weekly", text: "News" } })).id;
  await publishTemplate({ ...actor, templateId });
});
afterEach(() => local.close());

async function list(name: string, ...emails: string[]) {
  const { id } = await createAudience({ ...actor, payload: { name } });
  const added = [];
  for (const address of emails) {
    added.push(await createContact({ ...actor, audienceId: id, payload: { email: address } }));
  }
  return { audienceId: id, contacts: added };
}
/** Whom a broadcast to this list reaches. */
async function reached(audienceId: string) {
  const queue = leaseHonouringQueue(local);
  await createBroadcast(
    {
      payload: { audience_id: audienceId, from: "news@example.com", name: "Issue", template_id: templateId },
      principal: { ...actor, apiKeyId: null, environment: "test", scopes: null },
    },
    { queue, unsubscribeUrl: () => "https://paperboy.test/unsubscribe" },
  );
  return queue.calls.map(({ payload }) => (payload as { to: string[] }).to[0]).sort();
}
const liftSuppression = async () => {
  const [entry] = await listSuppressions({ ...actor, filter: { query: email } });
  await deleteSuppression({ ...actor, suppressionId: entry.id });
};

test("they get broadcasts again once somebody has said so, and not before", async () => {
  const weekly = await list("Weekly", email, "bo@example.net");
  const offers = await list("Offers", email, "bo@example.net");
  const [ann] = weekly.contacts;
  await unsubscribe({ key, token: createUnsubscribeToken({ contactId: ann.id, email, key, orgId }) });
  expect(await reached(weekly.audienceId)).toEqual(["bo@example.net"]);

  const again = { ...actor, audienceId: weekly.audienceId, contactId: ann.id };
  await expect(resubscribeContact(again)).rejects.toMatchObject({
    issues: [{ message: expect.stringContaining("suppression list") }],
  });
  await liftSuppression();
  // Taking them off that list does not put them back on this one.
  expect(await reached(weekly.audienceId)).toEqual(["bo@example.net"]);

  for (const [refused, code] of [
    [{ ...again, orgId: otherOrgId }, "CONTACT_NOT_FOUND"],
    [{ ...again, audienceId: offers.audienceId }, "CONTACT_NOT_FOUND"],
    [{ ...again, contactId: "ann" }, "CONTACT_NOT_FOUND"],
  ] as const) {
    await expect(resubscribeContact(refused)).rejects.toMatchObject({ code });
  }
  await expect(resubscribeContact({ ...again, actorUserId: memberId })).rejects.toThrow(AuthorizationError);
  expect(await reached(weekly.audienceId)).toEqual(["bo@example.net"]);

  await resubscribeContact(again);
  expect(await reached(weekly.audienceId)).toEqual([email, "bo@example.net"]);
  // They asked for this list, and may not want the other.
  expect(await reached(offers.audienceId)).toEqual(["bo@example.net"]);
});

test("the organisation's own opted-out contact does not keep them out", async () => {
  const weekly = await list("Weekly", email, "bo@example.net");
  await createTopLevelContact({ ...actor, payload: { email, unsubscribed: true } });
  expect(await reached(weekly.audienceId)).toEqual(["bo@example.net"]);
  await resubscribeContact({ ...actor, audienceId: weekly.audienceId, contactId: weekly.contacts[0].id });
  expect(await reached(weekly.audienceId)).toEqual([email, "bo@example.net"]);
});

test("asking for one list does not bring back the others", async () => {
  const weekly = await list("Weekly", email, "bo@example.net");
  const offers = await list("Offers", email, "bo@example.net");
  await createTopLevelContact({ ...actor, payload: { email, unsubscribed: true } });
  const other = { actorUserId, orgId: otherOrgId };
  const { id: theirs } = await createAudience({ ...other, payload: { name: "Theirs" } });
  await createContact({ ...other, audienceId: theirs, payload: { email } });

  await resubscribeContact({ ...actor, audienceId: weekly.audienceId, contactId: weekly.contacts[0].id });
  expect(await reached(weekly.audienceId)).toEqual([email, "bo@example.net"]);
  expect(await reached(offers.audienceId)).toEqual(["bo@example.net"]);
  const [untouched] = await local.db.select().from(contacts).where(eq(contacts.audienceId, theirs));
  expect(untouched.unsubscribedAt).toBeNull();

  await resubscribeContact({ ...actor, audienceId: offers.audienceId, contactId: offers.contacts[0].id });
  for (const { audienceId } of [weekly, offers]) {
    expect(await reached(audienceId)).toEqual([email, "bo@example.net"]);
  }
});
