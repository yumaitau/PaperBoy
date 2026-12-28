/** Mail that a stolen key has scheduled must be stoppable after the key is revoked. */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import type { LocalDatabase } from "../src/db/local";
import { messages } from "../src/db/schema";
import { createApiKey, revokeApiKey } from "../src/lib/api-keys";
import { AuthorizationError } from "../src/lib/authorization";
import { setJobQueueProducer } from "../src/lib/job-queue";
import { queueEmail } from "../src/lib/messages";
import { cancelEmailsOfRevokedKey, waitingEmailsByKey } from "../src/lib/waiting-emails";
import { runJob } from "../worker/jobs";
import { installD1TestDatabase, seedOrgUsers } from "./d1-test-helpers";
import { seedVerifiedDomain } from "./helpers/d1-seed";

const orgId = crypto.randomUUID();
const otherOrgId = crypto.randomUUID();
const [owner, agency] = [crypto.randomUUID(), crypto.randomUUID()];
let local: LocalDatabase;

beforeEach(async () => {
  local = installD1TestDatabase();
  setJobQueueProducer({ send: async () => {} });
  await seedOrgUsers(local, {
    members: [
      { orgId, role: "owner", userId: owner },
      { orgId: otherOrgId, role: "owner", userId: owner },
      { orgId, role: "agency", userId: agency },
    ],
    orgs: [orgId, otherOrgId],
  });
  await seedVerifiedDomain(local.db, orgId, "shop.example.com");
});
afterEach(() => {
  setJobQueueProducer(null);
  local.close();
});

const newKey = async (name: string) =>
  (await createApiKey({ actorUserId: owner, environment: "test", name, orgId })).id;
const schedule = async (apiKeyId: string, scheduled_at?: string) =>
  (
    await queueEmail({
      payload: { from: "a@shop.example.com", scheduled_at, subject: "Hello", text: "Hello", to: "ann@example.net" },
      principal: { actorUserId: owner, apiKeyId, environment: "test", orgId, scopes: null },
    })
  ).id;
const later = new Date(Date.now() + 300 * 86_400_000).toISOString();
const status = async (id: string) =>
  (await local.db.select().from(messages).where(eq(messages.id, id)))[0].status;

test("what a revoked key has waiting is counted and can be cancelled, and nothing else", async () => {
  const [stolen, good] = [await newKey("Stolen"), await newKey("Good")];
  const sent = await schedule(stolen);
  await runJob({ kind: "message", messageId: sent });
  const planted = [await schedule(stolen, later), await schedule(stolen, later)];
  const held = await schedule(stolen);
  const wanted = await schedule(good, later);
  expect(await waitingEmailsByKey({ orgId })).toEqual(new Map([[stolen, 3], [good, 1]]));
  expect(await waitingEmailsByKey({ orgId: otherOrgId })).toEqual(new Map());

  const cancel = (input: object = {}) =>
    cancelEmailsOfRevokedKey({ actorUserId: owner, apiKeyId: stolen, orgId, ...input });
  // An app whose key still works keeps its mail, whoever clicks.
  await expect(cancel()).rejects.toMatchObject({ code: "KEY_NOT_FOUND" });
  await revokeApiKey({ actorUserId: owner, apiKeyId: stolen, orgId });
  expect(await status(planted[0])).toBe("queued");

  await expect(cancel({ actorUserId: agency })).rejects.toThrow(AuthorizationError);
  await expect(cancel({ orgId: otherOrgId })).rejects.toMatchObject({ code: "KEY_NOT_FOUND" });
  expect(await status(planted[0])).toBe("queued");

  // One that a worker holds goes back to the queue if the provider puts it off.
  await local.db
    .update(messages)
    .set({ attemptCount: 1, lastAttemptAt: new Date(), leaseExpiresAt: new Date(1), status: "sending", workerId: "w" })
    .where(eq(messages.id, held));
  expect(await cancel()).toBe(2);
  await runJob({ kind: "message", messageId: held });
  for (const id of [...planted, held]) expect(await status(id)).toBe("cancelled");
  expect([await status(sent), await status(wanted)]).toEqual(["sent", "queued"]);
  expect(await waitingEmailsByKey({ orgId })).toEqual(new Map([[good, 1]]));
});
