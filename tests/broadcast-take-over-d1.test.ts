/** Broadcasts whose API key is revoked, or whose planner has left, before they have gone out. */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import type { LocalDatabase } from "../src/db/local";
import { apiKeys, orgMembers } from "../src/db/schema";
import { createApiKey, revokeApiKey } from "../src/lib/api-keys";
import { createAudience, createContact } from "../src/lib/audiences";
import { AuthorizationError } from "../src/lib/authorization";
import {
  broadcastsWithoutSender,
  createBroadcast,
  getBroadcast,
  processBroadcastJob,
  resumeBroadcast,
  takeOverBroadcast,
  unfinishedBroadcastsByKey,
} from "../src/lib/broadcasts";
import { setJobQueueProducer } from "../src/lib/job-queue";
import { createTemplate, publishTemplate } from "../src/lib/templates";
import { installD1TestDatabase, leaseHonouringQueue, seedOrgUsers } from "./d1-test-helpers";

const START = new Date("2090-03-01T09:00:00.000Z");
const PEOPLE = ["ann@example.net", "bo@example.net", "cy@example.net"];
const orgId = crypto.randomUUID();
const [planner, admin, member] = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
let local: LocalDatabase;
let apiKeyId: string;
let mailed: string[];
let afterFirst: () => Promise<void>;

beforeEach(async () => {
  local = installD1TestDatabase();
  setJobQueueProducer({ send: async () => {} });
  mailed = [];
  afterFirst = async () => {};
  await seedOrgUsers(local, {
    members: [
      { orgId, role: "owner", userId: planner },
      { orgId, role: "admin", userId: admin },
      { orgId, role: "member", userId: member },
    ],
    orgs: [orgId],
  });
  apiKeyId = (await createApiKey({ actorUserId: planner, environment: "live", name: "Laptop", orgId })).id;
});
afterEach(() => {
  setJobQueueProducer(null);
  local.close();
});

async function plan(withKey = true) {
  const actor = { actorUserId: planner, orgId };
  const audience = await createAudience({ ...actor, payload: { name: "Readers" } });
  for (const email of PEOPLE) await createContact({ ...actor, audienceId: audience.id, payload: { email } });
  const template = await createTemplate({ ...actor, payload: { name: "News", subject: "News", text: "News" } });
  await publishTemplate({ ...actor, templateId: template.id });
  const { id } = await createBroadcast(
    {
      payload: {
        audience_id: audience.id,
        from: "news@example.com",
        name: "March",
        scheduled_for: START.toISOString(),
        template_id: template.id,
      },
      principal: { ...actor, apiKeyId: withKey ? apiKeyId : null, environment: "live", scopes: null },
    },
    { unsubscribeUrl: () => "https://paperboy.test/unsubscribe" },
  );
  return id;
}
/** Let it run as the queue does, keeping count of who is mailed. */
async function run(broadcastId: string) {
  const leased = leaseHonouringQueue(local);
  await processBroadcastJob(
    { broadcastId, orgId },
    {
      now: () => START,
      queue: async (input) => {
        const message = await leased(input);
        mailed.push((input.payload as { to: string[] }).to[0]);
        if (mailed.length === 1) await afterFirst();
        return message;
      },
    },
  );
  return getBroadcast({ actorUserId: planner, broadcastId, orgId }).catch(() =>
    getBroadcast({ actorUserId: admin, broadcastId, orgId }),
  );
}
const revoke = () => revokeApiKey({ actorUserId: planner, apiKeyId, orgId });
const takeOver = (broadcastId: string, actorUserId = admin) =>
  takeOverBroadcast({ actorUserId, broadcastId, orgId }, { now: () => START });

test("one stopped halfway goes on under another account, and nobody gets it twice", async () => {
  const id = await plan();
  expect(await unfinishedBroadcastsByKey({ orgId })).toEqual(new Map([[apiKeyId, 1]]));
  expect(await broadcastsWithoutSender({ orgId })).toEqual(new Set());
  // As long as the key works there is nothing to take over.
  await expect(takeOver(id)).rejects.toMatchObject({ code: "INVALID_TRANSITION" });

  afterFirst = revoke;
  expect(await run(id)).toMatchObject({ holdReason: "sender_not_allowed", status: "paused" });
  expect(mailed).toHaveLength(1);
  // Resuming alone leaves it with the key that was revoked.
  await resumeBroadcast({ actorUserId: admin, broadcastId: id, orgId });
  expect((await run(id)).status).toBe("paused");
  expect(mailed).toHaveLength(1);

  await expect(takeOver(id, member)).rejects.toThrow(AuthorizationError);
  await expect(takeOver(crypto.randomUUID())).rejects.toMatchObject({ code: "BROADCAST_NOT_FOUND" });
  await takeOver(id);
  expect((await run(id)).status).toBe("completed");
  expect(mailed.sort()).toEqual(PEOPLE);
  expect(await unfinishedBroadcastsByKey({ orgId })).toEqual(new Map());
});

test("one that is not due yet is reported at once, and keeps its time", async () => {
  const id = await plan();
  await revoke();
  expect(await broadcastsWithoutSender({ orgId })).toEqual(new Set([id]));
  await takeOver(id);
  expect(await broadcastsWithoutSender({ orgId })).toEqual(new Set());
  const planned = await getBroadcast({ actorUserId: admin, broadcastId: id, orgId });
  expect(planned).toMatchObject({ scheduledFor: START, status: "scheduled" });
  expect((await run(id)).status).toBe("completed");
  expect(mailed.sort()).toEqual(PEOPLE);
});

test("so is one that somebody planned in the console before they left", async () => {
  const id = await plan(false);
  await local.db.delete(orgMembers).where(eq(orgMembers.userId, planner));
  expect(await broadcastsWithoutSender({ orgId })).toEqual(new Set([id]));
  await takeOver(id);
  expect((await run(id)).status).toBe("completed");
  expect(mailed.sort()).toEqual(PEOPLE);
});

test("a key that will have expired by then is reported in time, and can be taken over from", async () => {
  const id = await plan();
  const expires = async (at: number) =>
    local.db.update(apiKeys).set({ expiresAt: new Date(at) }).where(eq(apiKeys.id, apiKeyId));
  await expires(START.getTime() + 60_000);
  expect(await broadcastsWithoutSender({ orgId })).toEqual(new Set());
  await expect(takeOverBroadcast({ actorUserId: admin, broadcastId: id, orgId })).rejects.toMatchObject({
    code: "INVALID_TRANSITION",
  });
  // The key works today, and that is the day to say so.
  await expires(START.getTime() - 60_000);
  expect(await broadcastsWithoutSender({ orgId })).toEqual(new Set([id]));
  await takeOverBroadcast({ actorUserId: admin, broadcastId: id, orgId });
  expect(await broadcastsWithoutSender({ orgId })).toEqual(new Set());
  expect((await run(id)).status).toBe("completed");
  expect(mailed).toHaveLength(3);
});
