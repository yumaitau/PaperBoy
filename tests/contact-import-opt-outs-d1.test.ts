import { afterEach, beforeEach, expect, test } from "bun:test";
import type { LocalDatabase } from "../src/db/local";
import { createAudience, getActiveAudienceContacts, importContacts } from "../src/lib/audiences";
import { createContactImport, createSegment, listTopLevelContacts } from "../src/lib/segments";
import { installD1TestDatabase, seedOrgUsers } from "./d1-test-helpers";

let local: LocalDatabase;
let actor: { actorUserId: string; orgId: string };
beforeEach(async () => {
  local = installD1TestDatabase();
  actor = { actorUserId: crypto.randomUUID(), orgId: crypto.randomUUID() };
  await seedOrgUsers(local, {
    members: [{ orgId: actor.orgId, role: "admin", userId: actor.actorUserId }],
    orgs: [actor.orgId],
  });
});
afterEach(() => local.close());

const run = (csv: string, more = {}, now?: Date) =>
  createContactImport({ ...actor, now, payload: { csv, ...more } });

/** The organisation's own contacts, without the copies that audiences keep. */
const people = async () =>
  (await listTopLevelContacts(actor))
    .filter(({ audienceId }) => audienceId === null)
    .sort((a, b) => a.email.localeCompare(b.email));

test("a file of opt-outs counts for people already on the list", async () => {
  const audience = await createAudience({ ...actor, payload: { name: "Readers" } });
  await importContacts({
    ...actor,
    audienceId: audience.id,
    csv: "email\nada@example.net\ngrace@example.net\n",
  });
  const mailed = async () =>
    (await getActiveAudienceContacts({ audienceId: audience.id, orgId: actor.orgId }))
      .map(({ email }) => email)
      .sort();
  await run("email,first_name\nada@example.net,Ada\ngrace@example.net,Grace\n");
  expect(await mailed()).toEqual(["ada@example.net", "grace@example.net"]);

  // What another system exports. Nothing says how to treat existing contacts.
  const { id: segment } = await createSegment({ ...actor, payload: { name: "Moved" } });
  const at = new Date("2030-01-01T00:00:00Z");
  const file = "email,first_name,unsubscribed\nADA@example.net,,true\ngrace@example.net,G.,false\n";
  expect(await run(file, { segments: [{ id: segment }] }, at)).toMatchObject({
    createdRows: 0,
    skippedRows: 1,
    status: "completed",
    updatedRows: 1,
  });
  expect(await mailed()).toEqual(["grace@example.net"]);

  // Everything else about them is left alone.
  const [ada, grace] = await people();
  expect(ada).toMatchObject({ firstName: "Ada", segments: [], unsubscribedAt: at });
  expect(grace).toMatchObject({ firstName: "Grace", segments: [], unsubscribedAt: null });

  // Once is enough: the first date stays, and there is nothing left to do.
  expect(await run(file)).toMatchObject({ skippedRows: 2, updatedRows: 0 });
  expect((await people())[0]!.unsubscribedAt).toEqual(at);
});

test("no import subscribes somebody again", async () => {
  await run("email,unsubscribed\nada@example.net,yes\n");
  for (const on_conflict of ["skip", "upsert"]) {
    await run("email,unsubscribed\nada@example.net,no\n", { on_conflict });
    expect((await people())[0]!.unsubscribedAt).toBeInstanceOf(Date);
  }
});
