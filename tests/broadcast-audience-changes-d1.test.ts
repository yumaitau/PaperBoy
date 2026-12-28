/** What the console says about an audience that changed after a broadcast was planned. */
import { afterEach, beforeEach, expect, test } from "bun:test";
import type { LocalDatabase } from "../src/db/local";
import { createAudience, createContact, deleteContact } from "../src/lib/audiences";
import {
  createBroadcast,
  plannedAudienceChanges,
  processBroadcast,
  sendBroadcast,
  updateScheduledBroadcast,
} from "../src/lib/broadcasts";
import { createTopLevelContact, updateTopLevelContact } from "../src/lib/segments";
import { createSuppression } from "../src/lib/suppressions";
import { createTemplate, publishTemplate } from "../src/lib/templates";
import { installD1TestDatabase, leaseHonouringQueue, seedOrgUsers } from "./d1-test-helpers";

let local: LocalDatabase;
let audienceId: string;
let templateId: string;
const ids = new Map<string, string>();
const orgId = crypto.randomUUID();
const actorUserId = crypto.randomUUID();
const actor = { actorUserId, orgId };
const principal = { ...actor, apiKeyId: null, environment: "test" as const, scopes: null };
const dependencies = { unsubscribeUrl: (id: string) => `https://paperboy.test/unsubscribe?c=${id}` };

const add = async (...names: string[]) => {
  for (const name of names) {
    const contact = await createContact({ ...actor, audienceId, payload: { email: `${name}@example.net` } });
    ids.set(name, contact.id);
  }
};
const remove = (name: string) => deleteContact({ ...actor, audienceId, contactId: ids.get(name)! });
const optOut = (name: string) =>
  updateTopLevelContact({ ...actor, contactId: ids.get(name)!, payload: { unsubscribed: true } });

async function plan() {
  const { id } = await createBroadcast(
    {
      payload: {
        audience_id: audienceId,
        from: "news@example.com",
        name: "Issue",
        scheduled_for: new Date(Date.now() + 86_400_000).toISOString(),
        template_id: templateId,
      },
      principal,
    },
    dependencies,
  );
  await Bun.sleep(5);
  return id;
}
async function send(broadcastId: string) {
  await sendBroadcast({ ...actor, broadcastId, payload: {} });
  const queue = leaseHonouringQueue(local);
  await processBroadcast({ broadcastId, orgId }, { queue });
  return queue.calls.map((call) => (call.payload as { to: string[] }).to[0].split("@")[0]).sort();
}

beforeEach(async () => {
  local = installD1TestDatabase();
  await seedOrgUsers(local, {
    members: [{ orgId, role: "admin", userId: actorUserId }],
    orgs: [orgId],
  });
  audienceId = (await createAudience({ ...actor, payload: { name: "Readers" } })).id;
  templateId = (await createTemplate({ ...actor, payload: { name: "Weekly", subject: "Weekly", text: "News" } })).id;
  await publishTemplate({ ...actor, templateId });
  await add("stays", "leaves", "returns", "opts-out");
});
afterEach(() => local.close());

test("those who joined or were removed are counted, and get what the console says", async () => {
  const planned = await plan();
  expect(await plannedAudienceChanges({ orgId })).toEqual(new Map());

  await optOut("opts-out");
  await remove("opts-out");
  // They get it either way, or not at all, so there is nothing to say about them.
  await remove("returns");
  await add("returns", "joins", "joins-too", "blocked", "opted-out-everywhere");
  await createSuppression({ ...actor, payload: { email: "blocked@example.net", reason: "manual" } });
  await createTopLevelContact({ ...actor, payload: { email: "opted-out-everywhere@example.net", unsubscribed: true } });
  await remove("leaves");
  expect(await plannedAudienceChanges({ orgId })).toEqual(new Map([[planned, { joined: 2, removed: 1 }]]));
  expect(await plannedAudienceChanges({ orgId: crypto.randomUUID() })).toEqual(new Map());

  const again = await plan();
  expect(await plannedAudienceChanges({ orgId })).toEqual(new Map([[planned, { joined: 2, removed: 1 }]]));
  expect(await send(planned)).toEqual(["leaves", "returns", "stays"]);
  // Nothing can be changed about one that has gone.
  expect(await plannedAudienceChanges({ orgId })).toEqual(new Map());
  expect(await send(again)).toEqual(["joins", "joins-too", "returns", "stays"]);
});

test("the button plans it for everybody in the audience now", async () => {
  const planned = await plan();
  await add("joins");
  await remove("leaves");
  expect((await plannedAudienceChanges({ orgId })).get(planned)).toEqual({ joined: 1, removed: 1 });
  await updateScheduledBroadcast(
    { ...actor, broadcastId: planned, payload: { audience_id: audienceId } },
    dependencies,
  );
  expect(await plannedAudienceChanges({ orgId })).toEqual(new Map());
  expect(await send(planned)).toEqual(["joins", "opts-out", "returns", "stays"]);
});
