import { afterEach, beforeEach, expect, test } from "bun:test";
import { installTestDatabase, type LocalDatabase } from "../src/db/local";
import {
  events,
  messages,
  webhookDeliveries,
  webhookEndpoints,
} from "../src/db/schema";
import {
  enqueuePendingWebhook,
  flushJobDispatches,
  reconcilePendingJobs,
  requestEventWebhookJobs,
  setJobQueueProducer,
  type JobMessage,
} from "../src/lib/job-queue";
import { seedOrg } from "./helpers/d1-seed";

let local: LocalDatabase;
let sent: JobMessage[];

beforeEach(() => {
  local = installTestDatabase();
  sent = [];
  setJobQueueProducer({
    send: async (body) => {
      sent.push(body);
    },
  });
});

afterEach(() => {
  setJobQueueProducer(null);
  local.close();
});

test("reconcilePendingJobs and enqueuePendingWebhook skip disabled and deleted webhook endpoints", async () => {
  const { db } = local;
  const orgId = await seedOrg(db, "Reconcile webhook test");
  const messageId = crypto.randomUUID();
  const eventId = crypto.randomUUID();
  const disabledEndpointId = crypto.randomUUID();
  const deletedEndpointId = crypto.randomUUID();
  const enabledEndpointId = crypto.randomUUID();
  const dummyEncryptedSecret = "x".repeat(32);
  const past = new Date(Date.now() - 60_000);
  const older = new Date(Date.now() - 120_000);

  await db.insert(messages).values({
    from: "sender@example.com",
    id: messageId,
    orgId,
    status: "sent",
    sentAt: past,
    subject: "Reconcile test",
    textBody: "Body",
    to: ["reader@example.net"],
  });
  await db.insert(events).values({
    createdAt: past,
    data: {},
    id: eventId,
    messageId,
    type: "delivered",
  });
  await db.insert(webhookEndpoints).values([
    {
      enabled: false,
      encryptedSecret: dummyEncryptedSecret,
      id: disabledEndpointId,
      orgId,
      url: "https://hooks.example.com/disabled",
    },
    {
      enabled: true,
      encryptedSecret: dummyEncryptedSecret,
      id: enabledEndpointId,
      orgId,
      url: "https://hooks.example.com/enabled",
    },
  ]);

  const disabledDeliveryId = crypto.randomUUID();
  const deletedDeliveryId = crypto.randomUUID();
  const enabledDeliveryId = crypto.randomUUID();

  await db.insert(webhookDeliveries).values([
    {
      body: '{"type":"email.delivered"}',
      createdAt: older,
      encryptedSecret: dummyEncryptedSecret,
      endpointId: disabledEndpointId,
      eventId,
      id: disabledDeliveryId,
      nextAttemptAt: older,
      orgId,
      status: "queued",
      url: "https://hooks.example.com/disabled",
    },
    {
      body: '{"type":"email.delivered"}',
      createdAt: older,
      encryptedSecret: dummyEncryptedSecret,
      endpointId: deletedEndpointId,
      eventId,
      id: deletedDeliveryId,
      nextAttemptAt: older,
      orgId,
      status: "queued",
      url: "https://hooks.example.com/deleted",
    },
    {
      body: '{"type":"email.delivered"}',
      createdAt: past,
      encryptedSecret: dummyEncryptedSecret,
      endpointId: enabledEndpointId,
      eventId,
      id: enabledDeliveryId,
      nextAttemptAt: past,
      orgId,
      status: "queued",
      url: "https://hooks.example.com/enabled",
    },
  ]);

  // Even with limit=1 and older disabled/deleted rows, reconcile dispatches the enabled delivery.
  const counts = await reconcilePendingJobs({ PAPERBOY_JOB_RECONCILE_LIMIT: "1" });
  expect(counts.webhooks).toBe(1);
  expect(sent).toEqual([{ deliveryId: enabledDeliveryId, kind: "webhook" }]);

  sent = [];
  await enqueuePendingWebhook(disabledDeliveryId);
  await enqueuePendingWebhook(deletedDeliveryId);
  expect(sent).toEqual([]);

  await enqueuePendingWebhook(enabledDeliveryId);
  expect(sent).toEqual([{ deliveryId: enabledDeliveryId, kind: "webhook" }]);
});

test("requestEventWebhookJobs chunks >500 event IDs and skips disabled webhook endpoints", async () => {
  const { db } = local;
  const orgId = await seedOrg(db, "Chunked webhook fanout");
  const messageId = crypto.randomUUID();
  const enabledEndpointId = crypto.randomUUID();
  const disabledEndpointId = crypto.randomUUID();
  const dummyEncryptedSecret = "x".repeat(32);
  const past = new Date(Date.now() - 60_000);

  await db.insert(messages).values({
    from: "sender@example.com",
    id: messageId,
    orgId,
    status: "sent",
    sentAt: past,
    subject: "Chunked fanout",
    textBody: "Body",
    to: ["reader@example.net"],
  });
  await db.insert(webhookEndpoints).values([
    {
      enabled: true,
      encryptedSecret: dummyEncryptedSecret,
      id: enabledEndpointId,
      orgId,
      url: "https://hooks.example.com/enabled",
    },
    {
      enabled: false,
      encryptedSecret: dummyEncryptedSecret,
      id: disabledEndpointId,
      orgId,
      url: "https://hooks.example.com/disabled",
    },
  ]);

  const firstEventId = crypto.randomUUID();
  const lastEventId = crypto.randomUUID();
  const fillerIds = Array.from({ length: 505 }, () => crypto.randomUUID());
  const allEventIds = [firstEventId, ...fillerIds, lastEventId];

  await db.insert(events).values([
    { createdAt: past, data: {}, id: firstEventId, messageId, type: "delivered" },
    { createdAt: past, data: {}, id: lastEventId, messageId, type: "opened" },
  ]);

  const firstEnabledDeliveryId = crypto.randomUUID();
  const lastEnabledDeliveryId = crypto.randomUUID();
  const disabledDeliveryId = crypto.randomUUID();
  await db.insert(webhookDeliveries).values([
    {
      body: '{"type":"email.delivered"}',
      createdAt: past,
      encryptedSecret: dummyEncryptedSecret,
      endpointId: enabledEndpointId,
      eventId: firstEventId,
      id: firstEnabledDeliveryId,
      nextAttemptAt: past,
      orgId,
      status: "queued",
      url: "https://hooks.example.com/enabled",
    },
    {
      body: '{"type":"email.opened"}',
      createdAt: past,
      encryptedSecret: dummyEncryptedSecret,
      endpointId: enabledEndpointId,
      eventId: lastEventId,
      id: lastEnabledDeliveryId,
      nextAttemptAt: past,
      orgId,
      status: "queued",
      url: "https://hooks.example.com/enabled",
    },
    {
      body: '{"type":"email.opened"}',
      createdAt: past,
      encryptedSecret: dummyEncryptedSecret,
      endpointId: disabledEndpointId,
      eventId: lastEventId,
      id: disabledDeliveryId,
      nextAttemptAt: past,
      orgId,
      status: "queued",
      url: "https://hooks.example.com/disabled",
    },
  ]);

  requestEventWebhookJobs(allEventIds);
  await flushJobDispatches();

  const dispatchedIds = sent
    .filter((item): item is Extract<JobMessage, { kind: "webhook" }> => item.kind === "webhook")
    .map((item) => item.deliveryId)
    .sort();
  expect(dispatchedIds).toEqual([firstEnabledDeliveryId, lastEnabledDeliveryId].sort());
});
