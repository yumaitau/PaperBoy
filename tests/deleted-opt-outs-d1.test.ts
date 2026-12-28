import { afterEach, beforeEach, expect, test } from "bun:test";
import { and, eq, isNull } from "drizzle-orm";
import type { LocalDatabase } from "../src/db/local";
import { broadcastRecipients, contacts } from "../src/db/schema";
import {
  createAudience,
  deleteAudience,
  deleteContact,
  deleteUnsubscribedContacts,
  importContacts,
} from "../src/lib/audiences";
import { createBroadcast } from "../src/lib/broadcasts";
import { createTopLevelContact, deleteTopLevelContact, updateTopLevelContact } from "../src/lib/segments";
import { createTemplate, publishTemplate } from "../src/lib/templates";
import { installD1TestDatabase } from "./d1-test-helpers";
import { seedMember, seedOrg } from "./helpers/d1-seed";

const unsubscribeUrl = (id: string) => `https://paperboy.test/unsubscribe?contact=${id}`;
let local: LocalDatabase;
let actor: { actorUserId: string; orgId: string };
let audienceId: string;

/** Ann, Bob, and Cat are on the list of a broadcast for next month. */
beforeEach(async () => {
  local = installD1TestDatabase();
  const orgId = await seedOrg(local.db);
  actor = { actorUserId: await seedMember(local.db, [orgId], undefined, "owner"), orgId };
  audienceId = (await createAudience({ ...actor, payload: { name: "News" } })).id;
  await importContacts({
    ...actor,
    audienceId,
    csv: "email\nann@example.net\nbob@example.net\ncat@example.net",
  });
  await plan(audienceId);
});
afterEach(() => local.close());

async function plan(audience: string) {
  const { id } = await createTemplate({
    ...actor,
    payload: { name: crypto.randomUUID(), subject: "News", text: "News" },
  });
  await publishTemplate({ ...actor, templateId: id });
  await createBroadcast(
    {
      payload: {
        audience_id: audience,
        from: "news@shop.example.com",
        name: "News",
        scheduled_for: new Date(Date.now() + 30 * 24 * 60 * 60 * 1_000).toISOString(),
        template_id: id,
      },
      principal: { ...actor, apiKeyId: null, environment: "test", scopes: null },
    },
    { unsubscribeUrl },
  );
}
const contact = async (email: string) => {
  const [row] = await local.db
    .select()
    .from(contacts)
    .where(and(eq(contacts.email, email), eq(contacts.audienceId, audienceId)));
  return row.id;
};
/** An app or a member marks the contact, which only the contact remembers. */
const mark = (contactId: string) =>
  updateTopLevelContact({ ...actor, contactId, payload: { unsubscribed: true } });
const planned = async () =>
  Object.fromEntries(
    (await local.db.select().from(broadcastRecipients)).map(({ email, status }) => [email.split("@")[0], status]),
  );

const ways: Record<string, () => Promise<unknown>> = {
  "by its ID": async () => deleteTopLevelContact({ ...actor, contactId: await contact("ann@example.net") }),
  "from its audience": async () =>
    deleteContact({ ...actor, audienceId, contactId: await contact("ann@example.net") }),
  "in a clean-up": () => deleteUnsubscribedContacts({ ...actor, audienceId }),
};
for (const [way, remove] of Object.entries(ways)) {
  test(`a contact who opted out and is deleted ${way} stays off a planned broadcast`, async () => {
    await mark(await contact("ann@example.net"));
    await remove();
    expect(await planned()).toEqual({ ann: "suppressed", bob: "pending", cat: "pending" });
  });
}

test("so does everybody who opted out of an audience that is deleted", async () => {
  await mark(await contact("ann@example.net"));
  await mark(await contact("cat@example.net"));
  await deleteAudience({ ...actor, audienceId });
  expect(await planned()).toEqual({ ann: "suppressed", bob: "pending", cat: "suppressed" });
});

test("the organisation's own contact speaks for its address in every planned broadcast", async () => {
  await createTopLevelContact({ ...actor, payload: { email: "ann@example.net", unsubscribed: true } });
  await deleteTopLevelContact({ ...actor, contactId: "ann@example.net" });
  expect(await planned()).toEqual({ ann: "suppressed", bob: "pending", cat: "pending" });
  const left = await local.db.select().from(contacts).where(isNull(contacts.audienceId));
  expect(left).toEqual([]);
});

test("deleting anybody else changes no planned broadcast", async () => {
  await deleteContact({ ...actor, audienceId, contactId: await contact("ann@example.net") });
  const other = await createAudience({ ...actor, payload: { name: "Offers" } });
  await importContacts({ ...actor, audienceId: other.id, csv: "email\nbob@example.net" });
  const [bob] = await local.db.select().from(contacts).where(eq(contacts.audienceId, other.id));
  await mark(bob.id);
  await deleteUnsubscribedContacts({ ...actor, audienceId: other.id });
  // Somebody without the right to delete contacts changes nothing either.
  await mark(await contact("cat@example.net"));
  const stranger = await seedMember(local.db, [await seedOrg(local.db)], undefined, "owner");
  await expect(
    deleteUnsubscribedContacts({ actorUserId: stranger, audienceId, orgId: actor.orgId }),
  ).rejects.toThrow();
  expect(await planned()).toEqual({ ann: "pending", bob: "pending", cat: "pending" });
});
