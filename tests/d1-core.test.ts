import { afterEach, beforeEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { installTestDatabase, type LocalDatabase } from "../src/db/local";
import { events, messages, orgs, webhookDeliveries, webhookEndpoints } from "../src/db/schema";
import { insertMessageEvent, recordMessageEvent } from "../src/lib/message-events";
import { postgresWorkerStore as store } from "../src/lib/postgres-worker-store";

let local: LocalDatabase;

beforeEach(() => {
  local = installTestDatabase();
});
afterEach(() => local.close());

async function seed(options: { endpoints?: number; openTracking?: boolean } = {}) {
  const { db } = local;
  const [org] = await db
    .insert(orgs)
    .values({ name: "Org", outboundProvider: "cloudflare-email" })
    .returning();
  for (let i = 0; i < (options.endpoints ?? 0); i++) {
    await db.insert(webhookEndpoints).values({
      encryptedSecret: "x".repeat(40),
      orgId: org.id,
      url: `https://hooks.example.com/${i}`,
    });
  }
  const [message] = await db
    .insert(messages)
    .values({
      deliveryMode: "live",
      environment: "live",
      from: "a@example.com",
      html: "<p>hi</p>",
      nextAttemptAt: new Date(Date.now() - 1000),
      openTrackingEnabled: options.openTracking ?? false,
      orgId: org.id,
      outboundProvider: "cloudflare-email",
      subject: "s",
      to: ["x@example.com"],
    })
    .returning();
  return { message, org };
}

test("claim leases a due message exactly once", async () => {
  const { message } = await seed();
  const now = new Date();
  const lease = new Date(now.getTime() + 60_000);
  const claims = await Promise.all(
    ["w1", "w2", "w3"].map((workerId) =>
      store.claim({ deliveryModes: ["live"], leaseExpiresAt: lease, now, workerId }),
    ),
  );
  const winners = claims.filter(Boolean);
  expect(winners).toHaveLength(1);
  expect(winners[0]!.id).toBe(message.id);
  expect(winners[0]!.attemptCount).toBe(1);
  expect(winners[0]!.to).toEqual(["x@example.com"]);
});

test("markSent writes sent state, delivered event and webhook fan-out atomically", async () => {
  const { message } = await seed({ endpoints: 2 });
  const now = new Date();
  const claim = await store.claim({
    deliveryModes: ["live"],
    leaseExpiresAt: new Date(now.getTime() + 60_000),
    now,
    workerId: "w1",
  });
  expect(claim).not.toBeNull();

  const sent = await store.markSent({
    attemptCount: 1,
    messageId: message.id,
    now,
    providerMessageId: "cf-123",
    workerId: "w1",
  });
  expect(sent).toBe(true);

  const [row] = await local.db.select().from(messages).where(eq(messages.id, message.id));
  expect(row.status).toBe("sent");
  expect(row.workerId).toBeNull();
  const delivered = await local.db.select().from(events).where(eq(events.messageId, message.id));
  expect(delivered.map((event) => event.type)).toEqual(["delivered"]);
  const hooks = await local.db.select().from(webhookDeliveries);
  expect(hooks).toHaveLength(2);
  const body = JSON.parse(hooks[0].body);
  expect(body).toEqual({
    created_at: now.toISOString(),
    data: { email_id: message.id, environment: "live" },
    type: "email.delivered",
  });
  expect(hooks[0].id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
});

test("markSent by a worker that lost the lease writes nothing", async () => {
  const { message } = await seed({ endpoints: 1 });
  const now = new Date();
  await store.claim({
    deliveryModes: ["live"],
    leaseExpiresAt: new Date(now.getTime() + 60_000),
    now,
    workerId: "w1",
  });
  const sent = await store.markSent({
    attemptCount: 1,
    messageId: message.id,
    now,
    providerMessageId: null,
    workerId: "intruder",
  });
  expect(sent).toBe(false);
  expect(await local.db.select().from(events)).toHaveLength(0);
  expect(await local.db.select().from(webhookDeliveries)).toHaveLength(0);
});

test("opened events are recorded once", async () => {
  const { message } = await seed({ openTracking: true });
  const first = await recordMessageEvent({ messageId: message.id, type: "opened" });
  const second = await recordMessageEvent({ messageId: message.id, type: "opened" });
  expect(second.id).toBe(first.id);
  expect(await local.db.select().from(events)).toHaveLength(1);
});

test("insertMessageEvent returns the stored event", async () => {
  const { message } = await seed();
  const event = await insertMessageEvent({ messageId: message.id, type: "queued" });
  expect(event.type).toBe("queued");
  expect(event.messageId).toBe(message.id);
  expect(event.createdAt).toBeInstanceOf(Date);
});
