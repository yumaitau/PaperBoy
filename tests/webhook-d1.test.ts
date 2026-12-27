import { afterEach, beforeEach, expect, test } from "bun:test";
import { and, eq } from "drizzle-orm";
import { installTestDatabase, type LocalDatabase } from "../src/db/local";
import {
  messages,
  orgMembers,
  receivedEmails,
  webhookDeliveries,
  webhookEndpoints,
} from "../src/db/schema";
import { AuthorizationError } from "../src/lib/authorization";
import { interleaveBeforeNextBatch } from "./d1-test-helpers";
import { insertMessageEvent } from "../src/lib/message-events";
import { postgresWebhookStore } from "../src/lib/postgres-webhook-store";
import { postgresWorkerStore } from "../src/lib/postgres-worker-store";
import { verifyWebhookSignature } from "../src/lib/webhook-core";
import { processNextWebhook } from "../src/lib/webhook-worker-core";
import {
  configureWebhookEndpoint,
  createWebhook,
  deleteWebhook,
  getWebhookEndpoint,
  listWebhooks,
  replayWebhookEvent,
  updateWebhook,
} from "../src/lib/webhooks";
import { seedMember, seedOrg, startHookServer } from "./helpers/d1-seed";

let local: LocalDatabase;
beforeEach(() => {
  local = installTestDatabase();
});
afterEach(() => local.close());

// Ported from webhook-postgres.test.mjs. queueEmail (messages.ts) is not yet
// ported off db.transaction, so the queued message and its `queued` event are
// seeded directly; the idempotent queueEmail replay assertion lives with that port.
test("D1 fans message events into signed retrying webhook deliveries", async () => {
  const { db } = local;
  const orgId = await seedOrg(db, "Webhook integration");
  const userId = await seedMember(db, [orgId]);
  const encryptionKey = Buffer.alloc(32, 11);
  const hooks = startHookServer([503, 204, 204]);
  const endpointUrl = `${hooks.baseUrl}/paperboy-events`;

  try {
    const configured = await configureWebhookEndpoint({
      actorUserId: userId,
      allowInsecureLoopback: true,
      encryptionKey,
      now: new Date("2026-08-24T01:00:00.000Z"),
      orgId,
      payload: { url: endpointUrl },
    });
    const signingSecret = configured.signingSecret as string;
    expect(signingSecret).toMatch(/^whsec_/);
    const reconfigured = await configureWebhookEndpoint({
      actorUserId: userId,
      allowInsecureLoopback: true,
      encryptionKey,
      now: new Date("2026-08-24T01:00:01.000Z"),
      orgId,
      payload: { url: endpointUrl },
    });
    expect(reconfigured.endpoint.id).toBe(configured.endpoint.id);
    expect(reconfigured.signingSecret).toBeNull();
    expect(await getWebhookEndpoint({ actorUserId: userId, orgId })).toEqual({
      ...reconfigured.endpoint,
    });

    const [storedEndpoint] = await db
      .select()
      .from(webhookEndpoints)
      .where(eq(webhookEndpoints.orgId, orgId));
    expect(storedEndpoint.encryptedSecret.includes(signingSecret)).toBe(false);

    const createdAt = new Date();
    const [queued] = await db
      .insert(messages)
      .values({
        createdAt,
        from: "news@example.com",
        orgId,
        subject: "Private subject",
        textBody: "Private body",
        to: ["reader@example.net"],
      })
      .returning();
    await insertMessageEvent({
      createdAt,
      messageId: queued.id,
      type: "queued",
    });

    let deliveries = await db
      .select()
      .from(webhookDeliveries)
      .where(eq(webhookDeliveries.orgId, orgId));
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0].body.includes("reader@example.net")).toBe(false);
    expect(deliveries[0].body.includes("Private")).toBe(false);
    expect(deliveries[0].encryptedSecret.includes(signingSecret)).toBe(false);
    expect(JSON.parse(deliveries[0].body).type).toBe("email.queued");

    const firstAttemptAt = new Date(queued.createdAt.getTime() + 1_000);
    const retried = await processNextWebhook({
      encryptionKey,
      now: () => firstAttemptAt,
      store: postgresWebhookStore,
      workerId: "webhook-integration",
    });
    expect(retried.state).toBe("retry");
    const secondAttemptAt = new Date(firstAttemptAt.getTime() + 60_000);
    const delivered = await processNextWebhook({
      encryptionKey,
      now: () => secondAttemptAt,
      store: postgresWebhookStore,
      workerId: "webhook-integration",
    });
    expect(delivered.state).toBe("delivered");

    const eventAt = new Date(secondAttemptAt.getTime() + 1_000);
    const messageWorkerId = `message-worker-${crypto.randomUUID()}`;
    await db
      .update(messages)
      .set({
        attemptCount: 1,
        lastAttemptAt: eventAt,
        leaseExpiresAt: new Date(eventAt.getTime() + 300_000),
        status: "sending",
        updatedAt: eventAt,
        workerId: messageWorkerId,
      })
      .where(eq(messages.id, queued.id));
    expect(
      await postgresWorkerStore.markSent({
        attemptCount: 1,
        messageId: queued.id,
        now: eventAt,
        providerMessageId: null,
        workerId: messageWorkerId,
      }),
    ).toBe(true);

    deliveries = await db
      .select()
      .from(webhookDeliveries)
      .where(eq(webhookDeliveries.orgId, orgId));
    expect(deliveries).toHaveLength(2);
    expect(
      deliveries.map((delivery) => JSON.parse(delivery.body).type).sort(),
    ).toEqual(["email.delivered", "email.queued"]);
    const deliveredEvent = await processNextWebhook({
      encryptionKey,
      now: () => new Date(eventAt.getTime() + 1_000),
      store: postgresWebhookStore,
      workerId: "webhook-integration",
    });
    expect(deliveredEvent.state).toBe("delivered");

    deliveries = await db
      .select()
      .from(webhookDeliveries)
      .where(eq(webhookDeliveries.orgId, orgId));
    expect(
      deliveries
        .map((delivery) => [
          JSON.parse(delivery.body).type,
          delivery.status,
          delivery.attemptCount,
        ])
        .sort(),
    ).toEqual([
      ["email.delivered", "delivered", 1],
      ["email.queued", "delivered", 2],
    ]);

    const received = hooks.received;
    expect(received).toHaveLength(3);
    for (const request of received) {
      const timestamp = request.headers.get("webhook-timestamp") as string;
      expect(
        verifyWebhookSignature({
          body: request.body,
          headers: request.headers,
          now: new Date(Number(timestamp) * 1000),
          secret: signingSecret,
        }),
      ).toBe(true);
      expect(request.path).toBe("/paperboy-events");
    }
    expect(received[0].headers.get("webhook-id")).toBe(
      received[1].headers.get("webhook-id"),
    );
    expect(received[1].headers.get("webhook-id")).not.toBe(
      received[2].headers.get("webhook-id"),
    );
  } finally {
    hooks.stop();
  }
});

test("createWebhook and updateWebhook reject unsupported fields", async () => {
  const { db } = local;
  const orgId = await seedOrg(db, "Strict webhooks");
  const userId = await seedMember(db, [orgId]);
  const encryptionKey = Buffer.alloc(32, 12);

  await expect(
    createWebhook({
      actorUserId: userId,
      encryptionKey,
      orgId,
      payload: { extra: true, url: "https://hooks.example.com/events" },
    }),
  ).rejects.toMatchObject({ code: "INVALID_INPUT" });

  const { endpoint } = await createWebhook({
    actorUserId: userId,
    encryptionKey,
    orgId,
    payload: { url: "https://hooks.example.com/events" },
  });

  await expect(
    updateWebhook({
      actorUserId: userId,
      orgId,
      payload: { enabled: false, bogus: 1 },
      webhookId: endpoint.id,
    }),
  ).rejects.toMatchObject({ code: "INVALID_INPUT" });
});

test("replayWebhookEvent returns event types for both outbound and inbound webhook deliveries", async () => {
  const { db } = local;
  const orgId = await seedOrg(db, "Webhook replay");
  const userId = await seedMember(db, [orgId]);
  const encryptionKey = Buffer.alloc(32, 13);

  const { endpoint } = await createWebhook({
    actorUserId: userId,
    encryptionKey,
    orgId,
    payload: { url: "https://hooks.example.com/replay" },
  });
  const [stored] = await db
    .select({ encryptedSecret: webhookEndpoints.encryptedSecret })
    .from(webhookEndpoints)
    .where(eq(webhookEndpoints.id, endpoint.id));

  const createdAt = new Date("2026-08-24T01:00:00.000Z");
  const [messageRow] = await db
    .insert(messages)
    .values({
      createdAt,
      from: "news@example.com",
      orgId,
      subject: "Replay",
      textBody: "Body",
      to: ["reader@example.net"],
    })
    .returning({ id: messages.id });
  await insertMessageEvent({
    createdAt,
    messageId: messageRow.id,
    type: "queued",
  });
  const [outboundDelivery] = await db
    .select({ id: webhookDeliveries.id })
    .from(webhookDeliveries)
    .where(eq(webhookDeliveries.endpointId, endpoint.id));

  const [inboundEmail] = await db
    .insert(receivedEmails)
    .values({
      contentSha256: "a".repeat(64),
      createdAt,
      from: "sender@example.org",
      orgId,
      subject: "Hello",
      textBody: "Inbound body",
      to: ["inbox@example.com"],
      updatedAt: createdAt,
    })
    .returning({ id: receivedEmails.id });
  const [inboundDelivery] = await db
    .insert(webhookDeliveries)
    .values({
      attemptCount: 1,
      body: JSON.stringify({ type: "email.received" }),
      createdAt,
      encryptedSecret: stored.encryptedSecret,
      endpointId: endpoint.id,
      failedAt: createdAt,
      failureReason: "Remote endpoint returned HTTP 500.",
      lastAttemptAt: createdAt,
      lastErrorCode: "webhook_http_500",
      nextAttemptAt: createdAt,
      orgId,
      receivedEmailId: inboundEmail.id,
      responseStatus: 500,
      status: "failed",
      updatedAt: createdAt,
      url: endpoint.url,
    })
    .returning({ id: webhookDeliveries.id });

  const replayedOutbound = await replayWebhookEvent({
    actorUserId: userId,
    eventId: outboundDelivery.id,
    now: new Date("2026-08-24T01:05:00.000Z"),
    orgId,
    webhookId: endpoint.id,
  });
  expect(replayedOutbound.status).toBe("queued");
  expect(replayedOutbound.eventType).toBe("queued");

  const replayedInbound = await replayWebhookEvent({
    actorUserId: userId,
    eventId: inboundDelivery.id,
    now: new Date("2026-08-24T01:06:00.000Z"),
    orgId,
    webhookId: endpoint.id,
  });
  expect(replayedInbound.status).toBe("queued");
  expect(replayedInbound.eventType).toBe("received");

  // Disabling the endpoint blocks replay cleanly without altering failed deliveries.
  await db
    .update(webhookDeliveries)
    .set({
      failedAt: createdAt,
      failureReason: "Remote endpoint returned HTTP 500.",
      lastAttemptAt: createdAt,
      status: "failed",
    })
    .where(eq(webhookDeliveries.id, inboundDelivery.id));
  await db
    .update(webhookEndpoints)
    .set({ enabled: false })
    .where(eq(webhookEndpoints.id, endpoint.id));
  await expect(
    replayWebhookEvent({
      actorUserId: userId,
      eventId: inboundDelivery.id,
      now: new Date("2026-08-24T01:07:00.000Z"),
      orgId,
      webhookId: endpoint.id,
    }),
  ).rejects.toMatchObject({ code: "ENDPOINT_DISABLED" });
  // Non-UUID event IDs still check missing/disabled endpoints before EVENT_NOT_FOUND.
  await expect(
    replayWebhookEvent({
      actorUserId: userId,
      eventId: "not-a-uuid",
      orgId,
      webhookId: endpoint.id,
    }),
  ).rejects.toMatchObject({ code: "ENDPOINT_DISABLED" });
  await expect(
    replayWebhookEvent({
      actorUserId: userId,
      eventId: "not-a-uuid",
      orgId,
      webhookId: crypto.randomUUID(),
    }),
  ).rejects.toMatchObject({ code: "WEBHOOK_NOT_FOUND" });
  const [stillFailed] = await db
    .select({ status: webhookDeliveries.status })
    .from(webhookDeliveries)
    .where(eq(webhookDeliveries.id, inboundDelivery.id));
  expect(stillFailed?.status).toBe("failed");

  // Single-batch updateWebhook & deleteWebhook and 2-batch replayWebhookEvent.
  let batchCalls = 0;
  let standaloneStatements = 0;
  let insideBatch = false;
  const originalBatch = local.db.batch.bind(local.db);
  const originalQuery = local.sqlite.query.bind(local.sqlite);
  (local.db as unknown as { batch: typeof local.db.batch }).batch = (async (
    statements: Parameters<typeof local.db.batch>[0],
  ) => {
    batchCalls += 1;
    insideBatch = true;
    try {
      return await originalBatch(statements);
    } finally {
      insideBatch = false;
    }
  }) as unknown as typeof local.db.batch;
  local.sqlite.query = ((...args: Parameters<typeof local.sqlite.query>) => {
    if (!insideBatch) standaloneStatements += 1;
    return originalQuery(...args);
  }) as typeof local.sqlite.query;
  try {
    const enabledAgain = await updateWebhook({
      actorUserId: userId,
      orgId,
      payload: { enabled: true },
      webhookId: endpoint.id,
    });
    expect(enabledAgain.endpoint.enabled).toBe(true);
    expect(batchCalls).toBe(1);
    expect(standaloneStatements).toBe(0);

    batchCalls = 0;
    standaloneStatements = 0;
    const replayedAgain = await replayWebhookEvent({
      actorUserId: userId,
      eventId: outboundDelivery.id,
      now: new Date("2026-08-24T01:08:00.000Z"),
      orgId,
      webhookId: endpoint.id,
    });
    expect(replayedAgain.eventType).toBe("queued");
    expect(batchCalls).toBe(2);
    expect(standaloneStatements).toBe(0);

    batchCalls = 0;
    standaloneStatements = 0;
    await deleteWebhook({ actorUserId: userId, orgId, webhookId: endpoint.id });
    expect(batchCalls).toBe(1);
    expect(standaloneStatements).toBe(0);
  } finally {
    (local.db as unknown as { batch: typeof local.db.batch }).batch = originalBatch;
    local.sqlite.query = originalQuery;
  }
});

test("configureWebhookEndpoint and replayWebhookEvent fail closed if actor is concurrently demoted", async () => {
  const { db } = local;
  const orgId = await seedOrg(db, "Webhook TOCTOU");
  const userId = await seedMember(db, [orgId], "admin");
  const encryptionKey = Buffer.alloc(32, 19);

  // 1. Demoted before configureWebhookEndpoint insert batch writes nothing.
  const insertRace = interleaveBeforeNextBatch(local, async () => {
    await db
      .update(orgMembers)
      .set({ role: "member" })
      .where(and(eq(orgMembers.orgId, orgId), eq(orgMembers.userId, userId)));
  });
  try {
    await expect(
      configureWebhookEndpoint({
        actorUserId: userId,
        encryptionKey,
        orgId,
        payload: { url: "https://hooks.example.com/toctou" },
      }),
    ).rejects.toBeInstanceOf(AuthorizationError);
    expect(insertRace.fired()).toBe(true);
  } finally {
    insertRace.restore();
  }
  expect(
    await db.select().from(webhookEndpoints).where(eq(webhookEndpoints.orgId, orgId)),
  ).toHaveLength(0);

  // Restore admin, create endpoint + failed delivery, then demote before replayWebhookEvent write batch.
  await db
    .update(orgMembers)
    .set({ role: "admin" })
    .where(and(eq(orgMembers.orgId, orgId), eq(orgMembers.userId, userId)));
  const { endpoint } = await configureWebhookEndpoint({
    actorUserId: userId,
    encryptionKey,
    orgId,
    payload: { url: "https://hooks.example.com/toctou" },
  });
  const [stored] = await db
    .select({ encryptedSecret: webhookEndpoints.encryptedSecret })
    .from(webhookEndpoints)
    .where(eq(webhookEndpoints.id, endpoint.id));
  const at = new Date("2026-08-24T01:00:00.000Z");
  const [inboundEmail] = await db
    .insert(receivedEmails)
    .values({
      contentSha256: "b".repeat(64),
      createdAt: at,
      from: "sender@example.org",
      orgId,
      subject: "Hello",
      textBody: "Body",
      to: ["inbox@example.com"],
      updatedAt: at,
    })
    .returning({ id: receivedEmails.id });
  const [delivery] = await db
    .insert(webhookDeliveries)
    .values({
      attemptCount: 1,
      body: JSON.stringify({ type: "email.received" }),
      createdAt: at,
      encryptedSecret: stored!.encryptedSecret,
      endpointId: endpoint.id,
      failedAt: at,
      failureReason: "HTTP 500",
      lastAttemptAt: at,
      lastErrorCode: "webhook_http_500",
      nextAttemptAt: at,
      orgId,
      receivedEmailId: inboundEmail!.id,
      responseStatus: 500,
      status: "failed",
      updatedAt: at,
      url: endpoint.url,
    })
    .returning({ id: webhookDeliveries.id });

  const replayRace = interleaveBeforeNextBatch(local, async () => {
    await db
      .update(orgMembers)
      .set({ role: "member" })
      .where(and(eq(orgMembers.orgId, orgId), eq(orgMembers.userId, userId)));
  });
  try {
    await expect(
      replayWebhookEvent({
        actorUserId: userId,
        eventId: delivery!.id,
        now: new Date("2026-08-24T01:05:00.000Z"),
        orgId,
        webhookId: endpoint.id,
      }),
    ).rejects.toBeInstanceOf(AuthorizationError);
    expect(replayRace.fired()).toBe(true);
  } finally {
    replayRace.restore();
  }
  const [stillFailed] = await db
    .select({ status: webhookDeliveries.status })
    .from(webhookDeliveries)
    .where(eq(webhookDeliveries.id, delivery!.id));
  expect(stillFailed?.status).toBe("failed");

  // Demoted member cannot createWebhook and writes nothing.
  await expect(
    createWebhook({
      actorUserId: userId,
      encryptionKey,
      orgId,
      payload: { url: "https://hooks.example.com/denied" },
    }),
  ).rejects.toBeInstanceOf(AuthorizationError);
  expect(
    await db.select().from(webhookEndpoints).where(eq(webhookEndpoints.orgId, orgId)),
  ).toHaveLength(1);

  // Authorized createWebhook commits in a single guarded D1 batch.
  await db
    .update(orgMembers)
    .set({ role: "admin" })
    .where(and(eq(orgMembers.orgId, orgId), eq(orgMembers.userId, userId)));
  let batchCalls = 0;
  let standaloneStatements = 0;
  let insideBatch = false;
  const originalBatch = local.db.batch.bind(local.db);
  const originalQuery = local.sqlite.query.bind(local.sqlite);
  (local.db as unknown as { batch: typeof local.db.batch }).batch = (async (
    statements: Parameters<typeof local.db.batch>[0],
  ) => {
    batchCalls += 1;
    insideBatch = true;
    try {
      return await originalBatch(statements);
    } finally {
      insideBatch = false;
    }
  }) as unknown as typeof local.db.batch;
  local.sqlite.query = ((...args: Parameters<typeof local.sqlite.query>) => {
    if (!insideBatch) standaloneStatements += 1;
    return originalQuery(...args);
  }) as typeof local.sqlite.query;
  try {
    const created = await createWebhook({
      actorUserId: userId,
      encryptionKey,
      orgId,
      payload: { url: "https://hooks.example.com/single-batch" },
    });
    expect(created.endpoint.url).toBe("https://hooks.example.com/single-batch");
    expect(batchCalls).toBe(1);
    expect(standaloneStatements).toBe(0);
  } finally {
    (local.db as unknown as { batch: typeof local.db.batch }).batch = originalBatch;
    local.sqlite.query = originalQuery;
  }
});

test("setting up the one webhook never takes away an address of several", async () => {
  const { db } = local;
  const orgId = await seedOrg(db);
  const actor = { actorUserId: await seedMember(db, [orgId]), encryptionKey: Buffer.alloc(32, 11), orgId };
  // The first is the older one, however fast this runs.
  const now = new Date("2026-08-24T01:00:00.000Z");
  const configure = (path: string) =>
    configureWebhookEndpoint({ ...actor, now, payload: { url: `https://hooks.example.com/${path}` } });
  const addresses = async () => (await listWebhooks(actor)).map(({ url }) => new URL(url).pathname);

  const { endpoint } = await configure("orders");
  expect((await configure("orders-2")).endpoint.id).toBe(endpoint.id);
  expect(await addresses()).toEqual(["/orders-2"]);

  const second = await createWebhook({ ...actor, payload: { url: "https://hooks.example.com/billing" } });
  await expect(configure("new")).rejects.toMatchObject({ code: "SEVERAL_WEBHOOKS" });
  expect(await addresses()).toEqual(["/orders-2", "/billing"]);
  // Saying again what is so already is no change.
  expect((await configure("billing")).endpoint.id).toBe(second.endpoint.id);

  await deleteWebhook({ ...actor, webhookId: endpoint.id });
  expect((await configure("new")).endpoint.id).toBe(second.endpoint.id);
  expect(await addresses()).toEqual(["/new"]);
});
