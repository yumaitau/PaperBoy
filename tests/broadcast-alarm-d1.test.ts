/** Whether an uptime monitor hears of a planned broadcast that does not go out. */
import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { eq } from "drizzle-orm";
import type { LocalDatabase } from "../src/db/local";
import { broadcastRecipients, broadcasts } from "../src/db/schema";
import { createApiKey, revokeApiKey } from "../src/lib/api-keys";
import { createAudience, importContacts } from "../src/lib/audiences";
import { createBroadcast, pauseBroadcast, processBroadcastJob, takeOverBroadcast } from "../src/lib/broadcasts";
import { healthProblems } from "../src/lib/health";
import { touchJobHeartbeat } from "../src/lib/job-heartbeat";
import { setJobQueueProducer } from "../src/lib/job-queue";
import { OutboundProviderConfigurationError } from "../src/lib/outbound-provider-configuration";
import { RateLimitError } from "../src/lib/rate-limit-core";
import { createTemplate, publishTemplate } from "../src/lib/templates";
import { installD1TestDatabase, leaseHonouringQueue } from "./d1-test-helpers";
import { seedMember, seedOrg } from "./helpers/d1-seed";

const MINUTE = 60_000;
const DUE = Date.parse("2090-03-01T09:00:00.000Z");
let local: LocalDatabase;
let actor: { actorUserId: string; orgId: string };
let apiKeyId: string;
let id: string;

beforeEach(async () => {
  setSystemTime(new Date(DUE - 60 * MINUTE));
  local = installD1TestDatabase();
  setJobQueueProducer({ send: async () => {} });
  const orgId = await seedOrg(local.db);
  actor = { actorUserId: await seedMember(local.db, [orgId], undefined, "owner"), orgId };
  apiKeyId = (await createApiKey({ ...actor, environment: "live", name: "Laptop" })).id;
  const audience = await createAudience({ ...actor, payload: { name: "Readers" } });
  await importContacts({ ...actor, audienceId: audience.id, csv: "email\nann@example.net\nbo@example.net" });
  const template = await createTemplate({ ...actor, payload: { name: "News", subject: "News", text: "News" } });
  await publishTemplate({ ...actor, templateId: template.id });
  const payload = {
    audience_id: audience.id,
    from: "news@example.com",
    name: "March",
    scheduled_for: new Date(DUE).toISOString(),
    template_id: template.id,
  };
  const principal = { ...actor, apiKeyId, environment: "live", scopes: null } as const;
  id = (await createBroadcast({ payload, principal }, { unsubscribeUrl })).id;
});
afterEach(() => {
  setJobQueueProducer(null);
  setSystemTime();
  local.close();
});

const unsubscribeUrl = () => "https://paperboy.test/unsubscribe";
/** What a monitor is told this many minutes after the broadcast was due. */
async function told(minutes: number) {
  setSystemTime(new Date(DUE + minutes * MINUTE));
  await touchJobHeartbeat({ workerId: "cf-cron" });
  return healthProblems();
}
/** The queue takes it up, and `refuse` can stop it at the first or second person. */
async function run(refuse?: (at: number) => Error | undefined) {
  const queue = leaseHonouringQueue(local);
  let at = 0;
  await processBroadcastJob(
    { broadcastId: id, orgId: actor.orgId },
    {
      queue: async (input) => {
        const error = refuse?.(at);
        at += 1;
        if (error) throw error;
        return queue(input);
      },
      unsubscribeUrl,
    },
  );
}
const status = async () => (await local.db.select().from(broadcasts).where(eq(broadcasts.id, id)))[0].status;

test("one that nobody starts is a problem until it has gone out", async () => {
  expect(await told(-60)).toEqual([]);
  expect(await told(29)).toEqual([]);
  expect(await told(31)).toEqual(["broadcast"]);
  // With a test key it would reach nobody in any case.
  await local.db.update(broadcasts).set({ environment: "test" });
  expect(await told(31)).toEqual([]);
  await local.db.update(broadcasts).set({ environment: "live" });
  await run();
  expect(await status()).toBe("completed");
  expect(await told(32)).toEqual([]);
});

test("one whose key was revoked is a problem until somebody takes it over, for a day at most", async () => {
  await revokeApiKey({ ...actor, apiKeyId });
  await told(0);
  await run();
  expect(await status()).toBe("paused");
  expect(await told(1)).toEqual(["broadcast"]);
  expect(await told(23 * 60)).toEqual(["broadcast"]);
  expect(await told(25 * 60)).toEqual([]);
  await told(2);
  await takeOverBroadcast({ ...actor, broadcastId: id });
  expect(await told(3)).toEqual([]);
});

test("one that cannot be sent at the moment is a problem, waiting for the send limit is none", async () => {
  await told(0);
  await run(() => new RateLimitError("live", 1, 60));
  expect(await status()).toBe("scheduled");
  expect(await told(0)).toEqual([]);
  await told(2);
  await run(() => new OutboundProviderConfigurationError("CREDENTIALS_MISSING", "cloudflare-email"));
  expect(await status()).toBe("scheduled");
  expect(await told(3)).toEqual(["broadcast"]);
  // Somebody puts it off for a month, or pauses it: nobody waits for it now.
  const set = (values: object) => local.db.update(broadcasts).set(values).where(eq(broadcasts.id, id));
  await set({ scheduledFor: new Date(DUE + 30 * 24 * 60 * MINUTE) });
  expect(await told(3)).toEqual([]);
  await set({ pausedAt: new Date(), status: "paused" });
  expect(await told(3)).toEqual([]);
  await set({ pausedAt: null, scheduledFor: new Date(DUE), status: "scheduled" });
  await told(10);
  await run();
  expect(await told(10)).toEqual([]);
});

test("one that stands still halfway is a problem, and one that somebody paused is none", async () => {
  await told(0);
  await run((at) => (at === 1 ? new Error("The database went away.") : undefined)).catch(() => {});
  expect(await status()).toBe("running");
  // Somebody was reached a moment ago.
  expect(await told(29)).toEqual([]);
  // The email to the first person waits too, as nothing sends it here.
  expect(await told(31)).toEqual(["overdue_email", "broadcast"]);
  // A long one runs for hours, and is all right for as long as it reaches people.
  const reached = local.db.update(broadcastRecipients).set({ processedAt: new Date(DUE + 20 * MINUTE) });
  await reached.where(eq(broadcastRecipients.status, "queued"));
  expect(await told(49)).toEqual(["overdue_email"]);
  expect(await told(51)).toEqual(["overdue_email", "broadcast"]);
  await pauseBroadcast({ ...actor, broadcastId: id });
  expect(await told(52)).toEqual(["overdue_email"]);
});
