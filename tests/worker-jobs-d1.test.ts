import { afterEach, beforeEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import type { LocalDatabase } from "../src/db/local";
import { apiKeys, events, messages } from "../src/db/schema";
import { generateApiKey } from "../src/lib/api-key-crypto";
import { jobsWorkerIsLive } from "../src/lib/job-heartbeat";
import {
  setJobQueueProducer,
  type JobMessage,
} from "../src/lib/job-queue";
import { queueEmail } from "../src/lib/messages";
import { reconcile, runJob } from "../worker/jobs";
import { installD1TestDatabase, seedOrgUsers } from "./d1-test-helpers";

let local: LocalDatabase;
const previousWebhookKey = process.env.PAPERBOY_WEBHOOK_ENCRYPTION_KEY;

beforeEach(() => {
  local = installD1TestDatabase();
});

afterEach(() => {
  setJobQueueProducer(null);
  if (previousWebhookKey === undefined) {
    delete process.env.PAPERBOY_WEBHOOK_ENCRYPTION_KEY;
  } else {
    process.env.PAPERBOY_WEBHOOK_ENCRYPTION_KEY = previousWebhookKey;
  }
  local.close();
});

test("worker runJob delivers test-sink messages and reconcile dispatches due jobs + heartbeat", async () => {
  const orgId = crypto.randomUUID();
  const userId = crypto.randomUUID();
  const apiKeyId = crypto.randomUUID();
  const key = generateApiKey("test");
  await seedOrgUsers(local, {
    members: [{ orgId, role: "admin", userId }],
    orgs: [orgId],
  });
  await local.db.insert(apiKeys).values({
    createdByUserId: userId,
    environment: "test",
    id: apiKeyId,
    keyHash: key.keyHash,
    keyId: key.keyId,
    name: "Worker test key",
    orgId,
  });

  const queued = await queueEmail({
    payload: {
      from: "sender@example.com",
      subject: "Worker delivery",
      text: "Hello from worker",
      to: "reader@example.net",
    },
    principal: {
      actorUserId: userId,
      apiKeyId,
      environment: "test",
      orgId,
      scopes: null,
    },
  });

  const sentJobs: JobMessage[] = [];
  setJobQueueProducer({
    async send(body) {
      sentJobs.push(body);
    },
  });

  expect(await jobsWorkerIsLive()).toBe(false);
  await reconcile();
  expect(await jobsWorkerIsLive()).toBe(true);
  expect(sentJobs).toEqual([{ kind: "message", messageId: queued.id }]);

  await runJob({ kind: "message", messageId: queued.id });
  const [delivered] = await local.db
    .select()
    .from(messages)
    .where(eq(messages.id, queued.id));
  expect(delivered!.status).toBe("sent");
  expect(delivered!.sentAt).toBeInstanceOf(Date);

  const timeline = await local.db
    .select()
    .from(events)
    .where(eq(events.messageId, queued.id));
  expect(timeline.map((event) => event.type).sort()).toEqual([
    "delivered",
    "queued",
  ]);

  // Missing webhook encryption key causes webhook jobs to exit safely without throwing.
  delete process.env.PAPERBOY_WEBHOOK_ENCRYPTION_KEY;
  await expect(
    runJob({ deliveryId: crypto.randomUUID(), kind: "webhook" }),
  ).resolves.toBeUndefined();

  // Poison-pill non-object, unknown, or malformed-UUID job payloads exit safely
  // without throwing or claiming unrelated due messages.
  await expect(runJob(null as unknown as JobMessage)).resolves.toBeUndefined();
  await expect(
    runJob({ kind: "unknown" } as unknown as JobMessage),
  ).resolves.toBeUndefined();
  const unrelated = await queueEmail({
    payload: {
      from: "sender@example.com",
      subject: "Do not steal me",
      text: "Stay queued",
      to: "reader@example.net",
    },
    principal: {
      actorUserId: userId,
      apiKeyId,
      environment: "test",
      orgId,
      scopes: null,
    },
  });
  await expect(
    runJob({ kind: "message", messageId: "" }),
  ).resolves.toBeUndefined();
  await expect(
    runJob({ kind: "message", messageId: "not-a-uuid" }),
  ).resolves.toBeUndefined();
  await expect(
    runJob({ broadcastId: "bad", kind: "broadcast", orgId: "bad" }),
  ).resolves.toBeUndefined();
  await expect(
    runJob({ deliveryId: "", kind: "webhook" }),
  ).resolves.toBeUndefined();
  const [stillQueued] = await local.db
    .select({ status: messages.status })
    .from(messages)
    .where(eq(messages.id, unrelated.id));
  expect(stillQueued?.status).toBe("queued");
});
