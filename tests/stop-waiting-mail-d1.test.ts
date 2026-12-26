/** Mail of a broadcast that is all queued, but held back by the provider. */
import { afterEach, beforeEach, expect, test } from "bun:test";
import type { LocalDatabase } from "../src/db/local";
import { messages } from "../src/db/schema";
import { createAudience, importContacts } from "../src/lib/audiences";
import {
  cancelBroadcast,
  countWaitingBroadcastEmails,
  createBroadcast,
  deleteBroadcast,
  getBroadcast,
  processBroadcastJob,
} from "../src/lib/broadcasts";
import { postgresWorkerStore as store } from "../src/lib/postgres-worker-store";
import { createTemplate, publishTemplate } from "../src/lib/templates";
import { processNextMessage } from "../src/lib/worker-core";
import { installD1TestDatabase } from "./d1-test-helpers";
import { seedMember, seedOrg } from "./helpers/d1-seed";

const environment = {
  PAPERBOY_PUBLIC_URL: "https://paperboy.example.com",
  PAPERBOY_UNSUBSCRIBE_SIGNING_KEY: Buffer.alloc(32, 7).toString("base64"),
};
const original = Object.keys(environment).map((name) => [name, process.env[name]] as const);
let local: LocalDatabase;
let actor: { actorUserId: string; orgId: string };
beforeEach(async () => {
  Object.assign(process.env, environment);
  local = installD1TestDatabase();
  const orgId = await seedOrg(local.db);
  actor = { actorUserId: await seedMember(local.db, [orgId], undefined, "owner"), orgId };
});
afterEach(() => {
  for (const [name, value] of original) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  local.close();
});

/** Queue it to three people, of whom the first has it already. */
async function broadcast(subject: string) {
  const audience = await createAudience({ ...actor, payload: { name: subject } });
  await importContacts({
    ...actor,
    audienceId: audience.id,
    csv: "email\nann@example.net\nbob@example.net\ncat@example.net",
  });
  const { id: templateId } = await createTemplate({ ...actor, payload: { name: subject, subject, text: "News" } });
  await publishTemplate({ ...actor, templateId });
  const { id } = await createBroadcast({
    payload: { audience_id: audience.id, from: "news@shop.example.com", name: subject, template_id: templateId },
    principal: { ...actor, apiKeyId: null, environment: "test", scopes: null },
  });
  await processBroadcastJob({ broadcastId: id, orgId: actor.orgId });
  expect((await getBroadcast({ ...actor, broadcastId: id })).status).toBe("completed");
  return id;
}
async function deliverAll(limit = 100): Promise<string[]> {
  const sent: string[] = [];
  for (let turn = 0; turn < limit; turn += 1) {
    const { state } = await processNextMessage({
      adapter: {
        name: "test",
        send: async ({ subject, to }) => {
          sent.push(`${subject}: ${to[0]}`);
          return { providerMessageId: null };
        },
      },
      deliveryModes: ["test-sink"],
      store,
      workerId: "test",
    });
    if (state === "idle") break;
  }
  return sent;
}
const waiting = async (id: string) => (await countWaitingBroadcastEmails(actor)).get(id) ?? 0;

test("a completed broadcast can be cancelled for as long as some of it waits", async () => {
  const [stopped, other] = [await broadcast("Stopped"), await broadcast("Other")];
  expect(await deliverAll(1)).toHaveLength(1);
  expect((await waiting(stopped)) + (await waiting(other))).toBe(5);
  expect((await cancelBroadcast({ ...actor, broadcastId: stopped })).status).toBe("cancelled");
  const rest = await deliverAll();
  expect(rest.filter((entry) => entry.startsWith("Stopped"))).toEqual([]);
  expect(await waiting(stopped)).toBe(0);

  await expect(cancelBroadcast({ ...actor, broadcastId: other })).rejects.toMatchObject({
    code: "INVALID_TRANSITION",
  });
  expect((await getBroadcast({ ...actor, broadcastId: other })).status).toBe("completed");
});

test("deleting a broadcast stops what waits, whether it was cancelled first or not", async () => {
  const [cancelled, completed, kept] = [await broadcast("Cancelled"), await broadcast("Completed"), await broadcast("Kept")];
  await cancelBroadcast({ ...actor, broadcastId: cancelled });
  await deleteBroadcast({ ...actor, broadcastId: cancelled });
  const stranger = await seedMember(local.db, [await seedOrg(local.db)], undefined, "owner");
  await expect(
    deleteBroadcast({ actorUserId: stranger, broadcastId: completed, orgId: actor.orgId }),
  ).rejects.toThrow();
  expect(await waiting(completed)).toBe(3);
  await deleteBroadcast({ ...actor, broadcastId: completed });
  expect((await deliverAll()).toSorted()).toEqual(["Kept: ann@example.net", "Kept: bob@example.net", "Kept: cat@example.net"]);
  const statuses = (await local.db.select().from(messages)).map(({ status }) => status).toSorted();
  expect(statuses).toEqual([...Array(6).fill("cancelled"), ...Array(3).fill("sent")]);
  expect((await getBroadcast({ ...actor, broadcastId: kept })).status).toBe("completed");
});
