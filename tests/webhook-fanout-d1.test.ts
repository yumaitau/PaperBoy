import { afterEach, beforeEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { installTestDatabase, type LocalDatabase } from "../src/db/local";
import { messages, webhookDeliveries } from "../src/db/schema";
import { receiveInboundEmail } from "../src/lib/inbound";
import { insertMessageEvent } from "../src/lib/message-events";
import { postgresWebhookStore } from "../src/lib/postgres-webhook-store";
import { verifyWebhookSignature } from "../src/lib/webhook-core";
import { processNextWebhook } from "../src/lib/webhook-worker-core";
import { createWebhook } from "../src/lib/webhooks";
import { seedMember, seedOrg, startHookServer } from "./helpers/d1-seed";

let local: LocalDatabase;
let hooks: ReturnType<typeof startHookServer>;
beforeEach(() => {
  local = installTestDatabase();
  hooks = startHookServer();
});
afterEach(() => {
  hooks.stop();
  local.close();
});

async function setup() {
  const { db } = local;
  const orgId = await seedOrg(db, "Webhook fanout");
  const otherOrgId = await seedOrg(db, "Other webhook tenant");
  const actorUserId = await seedMember(db, [orgId, otherOrgId]);
  const encryptionKey = Buffer.alloc(32, 17);
  const secrets = new Map<string, string>();
  const endpoints: { id: string }[] = [];
  for (const [path, tenant, enabled] of [
    ["/first", orgId, true],
    ["/second", orgId, true],
    ["/disabled", orgId, false],
    ["/other-tenant", otherOrgId, true],
  ] as const) {
    const result = await createWebhook({
      actorUserId,
      encryptionKey,
      orgId: tenant,
      payload: { enabled, url: `${hooks.baseUrl}${path}` },
    });
    secrets.set(path, result.signingSecret as string);
    if (tenant === orgId && enabled) endpoints.push(result.endpoint);
  }
  const deliveries = () =>
    db
      .select()
      .from(webhookDeliveries)
      .where(eq(webhookDeliveries.orgId, orgId));
  const deliverOnce = async (rows: { id: string }[]) => {
    // Duplicate queue jobs race over the single conditional-UPDATE claim.
    const results = await Promise.all(
      rows.flatMap((row) =>
        [0, 1].map((i) =>
          processNextWebhook({
            deliveryId: row.id,
            encryptionKey,
            store: postgresWebhookStore,
            workerId: `fanout-${row.id}-${i}`,
          }),
        ),
      ),
    );
    expect(
      results.filter((result) => result.state === "delivered"),
    ).toHaveLength(rows.length);
    expect(results.filter((result) => result.state === "idle")).toHaveLength(
      rows.length,
    );
    expect(hooks.received).toHaveLength(rows.length);
    expect(hooks.received.map((call) => call.path).sort()).toEqual([
      "/first",
      "/second",
    ]);
    for (const call of hooks.received) {
      expect(
        verifyWebhookSignature({
          body: call.body,
          headers: call.headers,
          secret: secrets.get(call.path) as string,
        }),
      ).toBe(true);
    }
    expect(
      new Set(hooks.received.map((call) => call.headers.get("webhook-id")))
        .size,
    ).toBe(1);
    expect(
      (await deliveries()).every(
        (row) => row.status === "delivered" && row.attemptCount === 1,
      ),
    ).toBe(true);
    expect(
      await db
        .select()
        .from(webhookDeliveries)
        .where(eq(webhookDeliveries.orgId, otherOrgId)),
    ).toHaveLength(0);
  };
  return { db, deliveries, deliverOnce, endpoints, orgId };
}

test("D1 delivers received email to every enabled endpoint once despite concurrent replay", async () => {
  const f = await setup();
  const input = {
    payload: {
      from: "sender@example.org",
      message_id: `<${crypto.randomUUID()}@example.org>`,
      subject: "Fanout",
      text: "hello",
      to: ["reader@example.net"],
    },
    principal: { environment: "test" as const, orgId: f.orgId },
  };
  const results = (await Promise.all(
    [0, 1, 2].map(() => receiveInboundEmail(input)),
  )) as {
    id: string;
    replayed: boolean;
  }[];
  expect(new Set(results.map((row) => row.id)).size).toBe(1);
  expect(results.filter((row) => !row.replayed)).toHaveLength(1);
  const rows = await f.deliveries();
  expect(rows).toHaveLength(2);
  expect(rows.map((row) => row.endpointId).sort()).toEqual(
    f.endpoints.map((endpoint) => endpoint.id).sort(),
  );
  expect(
    rows.every(
      (row) => row.receivedEmailId === results[0].id && row.eventId === null,
    ),
  ).toBe(true);
  await f.deliverOnce(rows);
  expect(
    hooks.received.every(
      (call) => JSON.parse(call.body).type === "email.received",
    ),
  ).toBe(true);
  expect(
    ((await receiveInboundEmail(input)) as { replayed: boolean }).replayed,
  ).toBe(true);
  expect(await f.deliveries()).toHaveLength(2);
  // A repeated source/endpoint pair is still rejected by the unique index.
  const duplicate = { ...rows[0], id: crypto.randomUUID() };
  expect(
    await f.db
      .insert(webhookDeliveries)
      .values(duplicate)
      .onConflictDoNothing()
      .returning(),
  ).toHaveLength(0);
  expect(
    (await f.deliveries()).every(
      (row) => row.status === "delivered" && row.attemptCount === 1,
    ),
  ).toBe(true);
});

// The Postgres test drove this through queueEmail, which is owned by the
// messages port and still uses db.transaction. The fan-out it exercised is
// messageEventStatements, so record the queued event directly.
test("D1 fans outbound events to every enabled endpoint", async () => {
  const f = await setup();
  const [queued] = await f.db
    .insert(messages)
    .values({
      from: "sender@example.org",
      orgId: f.orgId,
      subject: "Outbound fanout",
      textBody: "hello",
      to: ["reader@example.net"],
    })
    .returning();
  await insertMessageEvent({ messageId: queued.id, type: "queued" });
  const rows = await f.deliveries();
  expect(rows).toHaveLength(2);
  expect(rows.map((row) => row.endpointId).sort()).toEqual(
    f.endpoints.map((endpoint) => endpoint.id).sort(),
  );
  expect(
    rows.every((row) => row.eventId !== null && row.receivedEmailId === null),
  ).toBe(true);
  expect(new Set(rows.map((row) => row.eventId)).size).toBe(1);
  await f.deliverOnce(rows);
  expect(
    hooks.received.every(
      (call) => JSON.parse(call.body).type === "email.queued",
    ),
  ).toBe(true);
  const duplicate = { ...rows[0], id: crypto.randomUUID() };
  expect(
    await f.db
      .insert(webhookDeliveries)
      .values(duplicate)
      .onConflictDoNothing()
      .returning(),
  ).toHaveLength(0);
});
