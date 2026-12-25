import { afterEach, beforeEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { installTestDatabase, type LocalDatabase } from "../src/db/local";
import {
  messages,
  webhookDeliveries,
  webhookEndpoints,
} from "../src/db/schema";
import { insertMessageEvent } from "../src/lib/message-events";
import { postgresWebhookStore } from "../src/lib/postgres-webhook-store";
import { postgresWorkerStore } from "../src/lib/postgres-worker-store";
import { verifyWebhookSignature } from "../src/lib/webhook-core";
import { processNextWebhook } from "../src/lib/webhook-worker-core";
import {
  configureWebhookEndpoint,
  createWebhook,
  getWebhookEndpoint,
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
