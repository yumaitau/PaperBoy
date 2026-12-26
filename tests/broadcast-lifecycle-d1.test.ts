import { afterEach, beforeEach, expect, test } from "bun:test";
import { and, eq } from "drizzle-orm";
import type { LocalDatabase } from "../src/db/local";
import {
  broadcastRecipients,
  broadcasts,
  contacts,
  emailSuppressions,
  events,
  messages,
  orgMembers,
  webhookDeliveries,
} from "../src/db/schema";
import { createAudience, createContact, importContacts } from "../src/lib/audiences";
import { AuthorizationError } from "../src/lib/authorization";
import {
  cancelBroadcast,
  createBroadcast,
  deleteBroadcast,
  listBroadcastClickedLinks,
  listBroadcastRecipients,
  listBroadcasts,
  pauseBroadcast,
  processNextScheduledBroadcast,
  resumeBroadcast,
  sendBroadcast,
  updateScheduledBroadcast,
} from "../src/lib/broadcasts";
import { postgresWebhookStore } from "../src/lib/postgres-webhook-store";
import { createTemplate, publishTemplate } from "../src/lib/templates";
import {
  createWebhook,
  replayWebhookEvent,
  updateWebhook,
} from "../src/lib/webhooks";
import {
  installD1TestDatabase,
  interleaveBeforeNextBatch,
  leaseHonouringQueue,
  seedOrgUsers,
} from "./d1-test-helpers";

let local: LocalDatabase;

beforeEach(() => {
  local = installD1TestDatabase();
});

afterEach(() => {
  local.close();
});

test("broadcast lifecycle covers same-ms updates, status transitions, accurate recipient views, and clicked links on D1", async () => {
  const orgId = crypto.randomUUID();
  const adminId = crypto.randomUUID();
  await seedOrgUsers(local, {
    members: [{ orgId, role: "admin", userId: adminId }],
    orgs: [orgId],
  });

  const audience = await createAudience({
    actorUserId: adminId,
    orgId,
    payload: { name: "Subscribers" },
  });
  await importContacts({
    actorUserId: adminId,
    audienceId: audience.id,
    csv: [
      "email,name",
      "alice@example.net,Alice",
      "bob@example.net,Bob",
      "carol@example.net,Carol",
    ].join("\n"),
    orgId,
  });

  const template = await createTemplate({
    actorUserId: adminId,
    orgId,
    payload: {
      html: '<p>Hello {{name}} <a href="https://example.com/news">Read</a></p>',
      name: "Weekly",
      subject: "Weekly issue",
      text: "Hello {{name}} https://example.com/news",
    },
  });
  await publishTemplate({ actorUserId: adminId, orgId, templateId: template.id });

  const fixedNow = new Date("2026-10-10T10:00:00.000Z");
  const scheduledFor = new Date("2026-10-11T10:00:00.000Z");
  const broadcast = await createBroadcast(
    {
      payload: {
        audience_id: audience.id,
        from: "news@example.com",
        name: "Issue 1",
        scheduled_for: scheduledFor.toISOString(),
        template_id: template.id,
      },
      principal: {
        actorUserId: adminId,
        apiKeyId: null,
        environment: "test",
        orgId,
        scopes: null,
      },
    },
    {
      now: () => fixedNow,
      unsubscribeUrl: (id) => `https://paperboy.test/unsubscribe?c=${id}`,
    },
  );
  expect(broadcast.status).toBe("scheduled");

  // Rapid same-timestamp edits advance updatedAt monotonically and keep recipients intact.
  const updatedA = await updateScheduledBroadcast(
    {
      actorUserId: adminId,
      broadcastId: broadcast.id,
      orgId,
      payload: { audience_id: audience.id, name: "Issue 1A" },
    },
    {
      now: () => fixedNow,
      unsubscribeUrl: (id) => `https://paperboy.test/unsubscribe?c=${id}`,
    },
  );
  expect(updatedA.updatedAt.getTime()).toBeGreaterThan(broadcast.updatedAt.getTime());
  expect(updatedA.progress.total).toBe(3);

  const updatedB = await updateScheduledBroadcast(
    {
      actorUserId: adminId,
      broadcastId: broadcast.id,
      orgId,
      payload: { name: "Issue 1B" },
    },
    { now: () => fixedNow },
  );
  expect(updatedB.updatedAt.getTime()).toBeGreaterThan(updatedA.updatedAt.getTime());
  expect(updatedB.name).toBe("Issue 1B");

  // Suppress Carol (as complained) and mark her unsubscribed in contacts too.
  await local.db.insert(emailSuppressions).values({
    createdAt: fixedNow,
    email: "carol@example.net",
    orgId,
    reason: "complained",
    updatedAt: fixedNow,
  });
  await local.db
    .update(contacts)
    .set({ unsubscribedAt: fixedNow })
    .where(eq(contacts.email, "carol@example.net"));

  // Start, pause, verify running/paused broadcasts cannot be deleted, resume & process.
  const started = await sendBroadcast(
    {
      actorUserId: adminId,
      broadcastId: broadcast.id,
      orgId,
      payload: {},
    },
    { now: () => fixedNow },
  );
  expect(started.status).toBe("running");

  await expect(
    deleteBroadcast({ actorUserId: adminId, broadcastId: broadcast.id, orgId }),
  ).rejects.toMatchObject({ code: "INVALID_TRANSITION" });

  const paused = await pauseBroadcast({
    actorUserId: adminId,
    broadcastId: broadcast.id,
    orgId,
  });
  expect(paused.status).toBe("paused");
  await expect(
    deleteBroadcast({ actorUserId: adminId, broadcastId: broadcast.id, orgId }),
  ).rejects.toMatchObject({ code: "INVALID_TRANSITION" });

  const queue = leaseHonouringQueue(local);
  const completed = await resumeBroadcast(
    { actorUserId: adminId, broadcastId: broadcast.id, orgId },
    { now: () => fixedNow, queue },
  );
  expect(completed.status).toBe("completed");
  expect(completed.progress.queued).toBe(2);
  expect(completed.progress.suppressed).toBe(1);

  // Add click + bounce events on Alice's and Bob's queued messages.
  const recipientsBeforeEvents = await listBroadcastRecipients({
    actorUserId: adminId,
    broadcastId: broadcast.id,
    orgId,
  });
  const alice = recipientsBeforeEvents.find((r) => r.email === "alice@example.net")!;
  const bob = recipientsBeforeEvents.find((r) => r.email === "bob@example.net")!;
  const carol = recipientsBeforeEvents.find((r) => r.email === "carol@example.net")!;

  // Suppressed recipient has null sentAt and reports unsubscribed=true despite complained suppression.
  // Alice's email is only queued so far.
  expect(alice.sentAt).toBeNull();
  await local.db
    .update(messages)
    .set({ sentAt: fixedNow, status: "sent" })
    .where(eq(messages.id, alice.messageId!));
  const [onceSent] = await listBroadcastRecipients({
    actorUserId: adminId,
    broadcastId: broadcast.id,
    email: "alice",
    orgId,
  });
  expect(onceSent.sentAt).toEqual(fixedNow);
  expect(carol.sentAt).toBeNull();
  expect(carol.unsubscribed).toBe(true);

  await local.db.insert(events).values([
    {
      createdAt: new Date("2026-10-10T10:05:00.000Z"),
      data: { url: "https://example.com/news" },
      messageId: alice.messageId!,
      sequence: 10,
      type: "clicked",
    },
    {
      createdAt: new Date("2026-10-10T10:06:00.000Z"),
      data: { url: "https://example.com/news" },
      messageId: bob.messageId!,
      sequence: 11,
      type: "clicked",
    },
    {
      createdAt: new Date("2026-10-10T10:07:00.000Z"),
      data: { bounce_type: "transient" },
      messageId: bob.messageId!,
      sequence: 12,
      type: "bounced",
    },
    {
      createdAt: new Date("2026-10-10T10:08:00.000Z"),
      data: { bounce_type: "permanent" },
      messageId: bob.messageId!,
      sequence: 13,
      type: "bounced",
    },
  ]);

  const bouncedPermanent = await listBroadcastRecipients({
    actorUserId: adminId,
    bounceType: "permanent",
    broadcastId: broadcast.id,
    orgId,
    type: "bounced",
  });
  expect(bouncedPermanent.map((r) => r.email)).toEqual(["bob@example.net"]);

  const clickedLinks = await listBroadcastClickedLinks({
    actorUserId: adminId,
    broadcastId: broadcast.id,
    orgId,
  });
  expect(clickedLinks).toEqual([
    { clickCount: 2, uniqueClicks: 2, url: "https://example.com/news" },
  ]);

  // Cancel a fresh scheduled broadcast and verify both cancelled and completed broadcasts delete cleanly.
  const second = await createBroadcast(
    {
      payload: {
        audience_id: audience.id,
        from: "news@example.com",
        name: "Issue 2",
        scheduled_for: scheduledFor.toISOString(),
        template_id: template.id,
      },
      principal: {
        actorUserId: adminId,
        apiKeyId: null,
        environment: "test",
        orgId,
        scopes: null,
      },
    },
    {
      now: () => fixedNow,
      unsubscribeUrl: (id) => `https://paperboy.test/unsubscribe?c=${id}`,
    },
  );
  const cancelled = await cancelBroadcast({
    actorUserId: adminId,
    broadcastId: second.id,
    orgId,
  });
  expect(cancelled.status).toBe("cancelled");
  const cancelledRecipients = await listBroadcastRecipients({
    actorUserId: adminId,
    broadcastId: second.id,
    orgId,
  });
  expect(cancelledRecipients.every((r) => r.sentAt === null)).toBe(true);

  await deleteBroadcast({ actorUserId: adminId, broadcastId: second.id, orgId });
  await deleteBroadcast({ actorUserId: adminId, broadcastId: broadcast.id, orgId });
});

test("webhook delivery store fences ownership, skips disabled endpoints, reclaims expired leases, and replays failed deliveries", async () => {
  const orgId = crypto.randomUUID();
  const adminId = crypto.randomUUID();
  await seedOrgUsers(local, {
    members: [{ orgId, role: "admin", userId: adminId }],
    orgs: [orgId],
  });

  const encryptionKey = Buffer.alloc(32, 13);
  const { endpoint } = await createWebhook({
    actorUserId: adminId,
    encryptionKey,
    orgId,
    payload: { url: "https://hooks.example.test/events" },
  });

  const t0 = new Date("2026-10-12T00:00:00.000Z");
  const messageId = crypto.randomUUID();
  const eventId = crypto.randomUUID();
  const deliveryId = crypto.randomUUID();
  await local.db.insert(messages).values({
    createdAt: t0,
    deliveryMode: "test-sink",
    environment: "test",
    from: "news@example.com",
    id: messageId,
    nextAttemptAt: t0,
    orgId,
    outboundProvider: "test-sink",
    status: "queued",
    subject: "Hook test",
    textBody: "Hi",
    to: ["reader@example.net"],
    updatedAt: t0,
  });
  await local.db.insert(events).values({
    createdAt: t0,
    data: {},
    id: eventId,
    messageId,
    sequence: 1,
    type: "queued",
  });
  await local.db.insert(webhookDeliveries).values({
    body: JSON.stringify({ type: "email.queued" }),
    createdAt: t0,
    encryptedSecret: "enc",
    endpointId: endpoint.id,
    eventId,
    id: deliveryId,
    nextAttemptAt: t0,
    orgId,
    status: "queued",
    updatedAt: t0,
    url: endpoint.url,
  });

  // Disabled endpoints are never claimed.
  await updateWebhook({
    actorUserId: adminId,
    orgId,
    payload: { enabled: false },
    webhookId: endpoint.id,
  });
  expect(
    await postgresWebhookStore.claim({
      deliveryId,
      leaseExpiresAt: new Date(t0.getTime() + 60_000),
      now: t0,
      workerId: "w-1",
    }),
  ).toBeNull();
  await expect(
    replayWebhookEvent({
      actorUserId: adminId,
      eventId: deliveryId,
      orgId,
      webhookId: endpoint.id,
    }),
  ).rejects.toMatchObject({ code: "ENDPOINT_DISABLED" });

  // Re-enable, claim, verify in-progress replay is blocked, and verify ownership fencing.
  await updateWebhook({
    actorUserId: adminId,
    orgId,
    payload: { enabled: true },
    webhookId: endpoint.id,
  });
  const claimed = await postgresWebhookStore.claim({
    deliveryId,
    leaseExpiresAt: new Date(t0.getTime() + 60_000),
    now: t0,
    workerId: "w-1",
  });
  expect(claimed?.attemptCount).toBe(1);

  await expect(
    replayWebhookEvent({
      actorUserId: adminId,
      eventId: deliveryId,
      orgId,
      webhookId: endpoint.id,
    }),
  ).rejects.toMatchObject({ code: "EVENT_IN_PROGRESS" });

  // Wrong worker cannot mark delivery failed.
  expect(
    await postgresWebhookStore.markFailed({
      attemptCount: 1,
      code: "http_500",
      deliveryId,
      now: t0,
      reason: "wrong worker",
      responseStatus: 500,
      workerId: "w-other",
    }),
  ).toBe(false);

  // After lease expiry, worker 2 reclaims and marks it failed.
  const t1 = new Date(t0.getTime() + 61_000);
  const reclaimed = await postgresWebhookStore.claim({
    deliveryId,
    leaseExpiresAt: new Date(t1.getTime() + 60_000),
    now: t1,
    workerId: "w-2",
  });
  expect(reclaimed?.attemptCount).toBe(2);
  expect(
    await postgresWebhookStore.markFailed({
      attemptCount: 2,
      code: "http_500",
      deliveryId,
      now: t1,
      reason: "endpoint error",
      responseStatus: 500,
      workerId: "w-2",
    }),
  ).toBe(true);

  // Replay re-queues the failed delivery.
  const replayed = await replayWebhookEvent({
    actorUserId: adminId,
    eventId: deliveryId,
    now: new Date(t1.getTime() + 1_000),
    orgId,
    webhookId: endpoint.id,
  });
  expect(replayed.status).toBe("queued");
});

test("listBroadcastClickedLinks reports clicked dynamic URLs even when template has no static http links", async () => {
  const { db } = local;
  const orgId = crypto.randomUUID();
  const adminId = crypto.randomUUID();
  await seedOrgUsers(local, {
    members: [{ orgId, role: "admin", userId: adminId }],
    orgs: [orgId],
  });
  const audience = await createAudience({
    actorUserId: adminId,
    orgId,
    payload: { name: "Dynamic readers" },
  });
  await createContact({
    actorUserId: adminId,
    audienceId: audience.id,
    orgId,
    payload: { email: "alice@example.net", name: "Alice" },
  });
  await createContact({
    actorUserId: adminId,
    audienceId: audience.id,
    orgId,
    payload: { email: "bob@example.net", name: "Bob" },
  });
  const template = await createTemplate({
    actorUserId: adminId,
    orgId,
    payload: {
      html: '<p>Hello {{name}} <a href="{{unsubscribe_url}}">Manage</a></p>',
      name: "Variable link",
      subject: "Issue",
      text: "Hello {{name}}",
    },
  });
  await publishTemplate({
    actorUserId: adminId,
    orgId,
    templateId: template.id,
  });
  const fixedNow = new Date("2026-10-10T10:00:00.000Z");
  const scheduledFor = new Date("2026-10-10T11:00:00.000Z");
  const broadcast = await createBroadcast(
    {
      payload: {
        audience_id: audience.id,
        from: "news@example.com",
        name: "Dynamic Issue",
        scheduled_for: scheduledFor.toISOString(),
        template_id: template.id,
      },
      principal: {
        actorUserId: adminId,
        apiKeyId: null,
        environment: "test",
        orgId,
        scopes: null,
      },
    },
    {
      now: () => fixedNow,
      unsubscribeUrl: (id) => `https://paperboy.test/unsubscribe?c=${id}`,
    },
  );
  const [aliceMsg, bobMsg] = await db
    .insert(messages)
    .values([
      {
        createdAt: fixedNow,
        from: "news@example.com",
        orgId,
        sentAt: fixedNow,
        status: "sent",
        subject: "Issue",
        textBody: "Hello Alice",
        to: ["alice@example.net"],
      },
      {
        createdAt: fixedNow,
        from: "news@example.com",
        orgId,
        sentAt: fixedNow,
        status: "sent",
        subject: "Issue",
        textBody: "Hello Bob",
        to: ["bob@example.net"],
      },
    ])
    .returning({ id: messages.id });
  const recipientRows = await db
    .select({ email: broadcastRecipients.email, id: broadcastRecipients.id })
    .from(broadcastRecipients)
    .where(eq(broadcastRecipients.broadcastId, broadcast.id));
  const aliceRecipient = recipientRows.find((r) => r.email === "alice@example.net")!;
  const bobRecipient = recipientRows.find((r) => r.email === "bob@example.net")!;
  await db
    .update(broadcastRecipients)
    .set({ messageId: aliceMsg.id, status: "queued" })
    .where(eq(broadcastRecipients.id, aliceRecipient.id));
  await db
    .update(broadcastRecipients)
    .set({ messageId: bobMsg.id, status: "queued" })
    .where(eq(broadcastRecipients.id, bobRecipient.id));
  await db.insert(events).values([
    {
      createdAt: new Date("2026-10-10T11:05:00.000Z"),
      data: { url: "https://example.com/offer/fall" },
      messageId: aliceMsg.id,
      sequence: 1,
      type: "clicked",
    },
    {
      createdAt: new Date("2026-10-10T11:06:00.000Z"),
      data: { url: "https://example.com/offer/fall" },
      messageId: bobMsg.id,
      sequence: 1,
      type: "clicked",
    },
  ]);

  const clicked = await listBroadcastClickedLinks({
    actorUserId: adminId,
    broadcastId: broadcast.id,
    orgId,
  });
  expect(clicked).toEqual([
    { clickCount: 2, uniqueClicks: 2, url: "https://example.com/offer/fall" },
  ]);

  // Malformed or empty url values are ignored by SQL aggregation.
  const [emptyUrlMsg, numericUrlMsg] = await db
    .insert(messages)
    .values([
      {
        createdAt: fixedNow,
        from: "news@example.com",
        orgId,
        sentAt: fixedNow,
        status: "sent",
        subject: "Issue",
        textBody: "Hello Carol",
        to: ["carol@example.net"],
      },
      {
        createdAt: fixedNow,
        from: "news@example.com",
        orgId,
        sentAt: fixedNow,
        status: "sent",
        subject: "Issue",
        textBody: "Hello Dave",
        to: ["dave@example.net"],
      },
    ])
    .returning({ id: messages.id });
  await db.insert(broadcastRecipients).values([
    {
      broadcastId: broadcast.id,
      data: {},
      email: "carol@example.net",
      messageId: emptyUrlMsg.id,
      position: 2,
      status: "queued",
    },
    {
      broadcastId: broadcast.id,
      data: {},
      email: "dave@example.net",
      messageId: numericUrlMsg.id,
      position: 3,
      status: "queued",
    },
  ]);
  await db.insert(events).values([
    {
      createdAt: new Date("2026-10-10T11:08:00.000Z"),
      data: { url: "" },
      messageId: emptyUrlMsg.id,
      sequence: 1,
      type: "clicked",
    },
    {
      createdAt: new Date("2026-10-10T11:09:00.000Z"),
      data: { url: 42 },
      messageId: numericUrlMsg.id,
      sequence: 1,
      type: "clicked",
    },
  ]);
  expect(
    await listBroadcastClickedLinks({
      actorUserId: adminId,
      broadcastId: broadcast.id,
      orgId,
    }),
  ).toEqual([
    { clickCount: 2, uniqueClicks: 2, url: "https://example.com/offer/fall" },
  ]);

  // Control characters and oversized email filters are rejected; whitespace-only is trimmed.
  await expect(
    listBroadcastRecipients({
      actorUserId: adminId,
      broadcastId: broadcast.id,
      email: "alice\r\n@example.net",
      orgId,
    }),
  ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
  await expect(
    listBroadcastRecipients({
      actorUserId: adminId,
      broadcastId: broadcast.id,
      email: "a".repeat(321),
      orgId,
    }),
  ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
  const whitespaceFiltered = await listBroadcastRecipients({
    actorUserId: adminId,
    broadcastId: broadcast.id,
    email: "   ",
    orgId,
  });
  expect(whitespaceFiltered).toHaveLength(4);

  // Control characters in bounceType are rejected before trimming.
  await expect(
    listBroadcastRecipients({
      actorUserId: adminId,
      bounceType: "\npermanent",
      broadcastId: broadcast.id,
      orgId,
      type: "bounced",
    }),
  ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });

  // processNextScheduledBroadcast claims a due scheduled broadcast atomically.
  const queue = leaseHonouringQueue(local);
  const processed = await processNextScheduledBroadcast({
    now: () => scheduledFor,
    queue,
  });
  expect(processed).toBe(true);
  expect(
    await processNextScheduledBroadcast({ now: () => scheduledFor, queue }),
  ).toBe(false);
});

test("listBroadcasts runs in a single D1 batch and broadcast mutations fail closed on concurrent demotion", async () => {
  const { db } = local;
  const orgId = crypto.randomUUID();
  const adminId = crypto.randomUUID();
  await seedOrgUsers(local, {
    members: [{ orgId, role: "admin", userId: adminId }],
    orgs: [orgId],
  });

  const audience = await createAudience({
    actorUserId: adminId,
    orgId,
    payload: { name: "Subscribers" },
  });
  await createContact({
    actorUserId: adminId,
    audienceId: audience.id,
    orgId,
    payload: { email: "alice@example.net", name: "Alice" },
  });
  const template = await createTemplate({
    actorUserId: adminId,
    orgId,
    payload: {
      html: "<p>Hello {{name}}</p>",
      name: "Weekly",
      subject: "Issue",
      text: "Hello {{name}}",
    },
  });
  await publishTemplate({
    actorUserId: adminId,
    orgId,
    templateId: template.id,
  });

  const fixedNow = new Date("2026-10-10T10:00:00.000Z");
  const scheduledFor = new Date("2026-10-11T10:00:00.000Z");

  const setRole = async (role: "admin" | "member") => {
    await db
      .update(orgMembers)
      .set({ role })
      .where(and(eq(orgMembers.orgId, orgId), eq(orgMembers.userId, adminId)));
  };

  // 1. Concurrent demotion during createBroadcast writes neither broadcast nor recipients.
  const createRace = interleaveBeforeNextBatch(local, () => setRole("member"));
  try {
    await expect(
      createBroadcast(
        {
          payload: {
            audience_id: audience.id,
            from: "news@example.com",
            name: "Blocked broadcast",
            scheduled_for: scheduledFor.toISOString(),
            template_id: template.id,
          },
          principal: {
            actorUserId: adminId,
            apiKeyId: null,
            environment: "test",
            orgId,
            scopes: null,
          },
        },
        {
          now: () => fixedNow,
          unsubscribeUrl: (id) => `https://paperboy.test/unsubscribe?c=${id}`,
        },
      ),
    ).rejects.toBeInstanceOf(AuthorizationError);
  } finally {
    createRace.restore();
  }
  expect(createRace.fired()).toBe(true);
  expect(
    await db.select({ id: broadcasts.id }).from(broadcasts).where(eq(broadcasts.orgId, orgId)),
  ).toHaveLength(0);
  expect(await db.select({ id: broadcastRecipients.id }).from(broadcastRecipients)).toHaveLength(0);

  await setRole("admin");
  const created = await createBroadcast(
    {
      payload: {
        audience_id: audience.id,
        from: "news@example.com",
        name: "Allowed broadcast",
        scheduled_for: scheduledFor.toISOString(),
        template_id: template.id,
      },
      principal: {
        actorUserId: adminId,
        apiKeyId: null,
        environment: "test",
        orgId,
        scopes: null,
      },
    },
    {
      now: () => fixedNow,
      unsubscribeUrl: (id) => `https://paperboy.test/unsubscribe?c=${id}`,
    },
  );

  // 2. listBroadcasts runs in a single D1 batch with no standalone queries.
  let batchCalls = 0;
  let insideBatch = false;
  let standaloneStatements = 0;
  const originalBatch = db.batch.bind(db);
  const originalQuery = local.sqlite.query.bind(local.sqlite);
  db.batch = (async (...args: Parameters<typeof db.batch>) => {
    batchCalls += 1;
    insideBatch = true;
    try {
      return await originalBatch(...args);
    } finally {
      insideBatch = false;
    }
  }) as unknown as typeof db.batch;
  local.sqlite.query = ((...args: Parameters<typeof local.sqlite.query>) => {
    if (!insideBatch) standaloneStatements += 1;
    return originalQuery(...args);
  }) as typeof local.sqlite.query;
  try {
    const listed = await listBroadcasts({ actorUserId: adminId, orgId });
    expect(listed).toHaveLength(1);
    expect(listed[0]?.progress.pending).toBe(1);
    expect(listed[0]?.progress.total).toBe(1);
    // Content can be megabytes each, and no list shows it.
    expect(listed[0]).not.toHaveProperty("templateHtml");
    expect(listed[0]).not.toHaveProperty("templateText");
    expect(batchCalls).toBe(1);
    expect(standaloneStatements).toBe(0);
  } finally {
    db.batch = originalBatch;
    local.sqlite.query = originalQuery;
  }

  // 3. Concurrent demotion during updateScheduledBroadcast leaves row unchanged.
  const updateRace = interleaveBeforeNextBatch(local, () => setRole("member"));
  try {
    await expect(
      updateScheduledBroadcast(
        {
          actorUserId: adminId,
          broadcastId: created.id,
          orgId,
          payload: { name: "Unauthorized rename" },
        },
        { now: () => fixedNow },
      ),
    ).rejects.toBeInstanceOf(AuthorizationError);
  } finally {
    updateRace.restore();
  }
  expect(updateRace.fired()).toBe(true);
  const [afterUpdate] = await db
    .select({ name: broadcasts.name })
    .from(broadcasts)
    .where(eq(broadcasts.id, created.id));
  expect(afterUpdate?.name).toBe("Allowed broadcast");

  // 4. Concurrent demotion during pauseBroadcast, resumeBroadcast, and cancelBroadcast leaves status intact.
  await setRole("admin");
  await sendBroadcast(
    { actorUserId: adminId, broadcastId: created.id, orgId, payload: {} },
    { now: () => fixedNow },
  );

  const pauseRace = interleaveBeforeNextBatch(local, () => setRole("member"));
  try {
    await expect(
      pauseBroadcast({ actorUserId: adminId, broadcastId: created.id, orgId }),
    ).rejects.toBeInstanceOf(AuthorizationError);
  } finally {
    pauseRace.restore();
  }
  expect(pauseRace.fired()).toBe(true);
  expect(
    (await db.select({ status: broadcasts.status }).from(broadcasts).where(eq(broadcasts.id, created.id)))[0]
      ?.status,
  ).toBe("running");

  await setRole("admin");
  await pauseBroadcast({ actorUserId: adminId, broadcastId: created.id, orgId });

  const resumeRace = interleaveBeforeNextBatch(local, () => setRole("member"));
  try {
    await expect(
      resumeBroadcast({ actorUserId: adminId, broadcastId: created.id, orgId }),
    ).rejects.toBeInstanceOf(AuthorizationError);
  } finally {
    resumeRace.restore();
  }
  expect(resumeRace.fired()).toBe(true);
  expect(
    (await db.select({ status: broadcasts.status }).from(broadcasts).where(eq(broadcasts.id, created.id)))[0]
      ?.status,
  ).toBe("paused");

  await setRole("admin");
  const cancelRace = interleaveBeforeNextBatch(local, () => setRole("member"));
  try {
    await expect(
      cancelBroadcast({ actorUserId: adminId, broadcastId: created.id, orgId }),
    ).rejects.toBeInstanceOf(AuthorizationError);
  } finally {
    cancelRace.restore();
  }
  expect(cancelRace.fired()).toBe(true);
  expect(
    (await db.select({ status: broadcasts.status }).from(broadcasts).where(eq(broadcasts.id, created.id)))[0]
      ?.status,
  ).toBe("paused");
  expect(
    (
      await db
        .select({ status: broadcastRecipients.status })
        .from(broadcastRecipients)
        .where(eq(broadcastRecipients.broadcastId, created.id))
    )[0]?.status,
  ).toBe("pending");
});

test("listBroadcastRecipients chunks >500 emails and message IDs across D1 statements", async () => {
  const { db } = local;
  const orgId = crypto.randomUUID();
  const adminId = crypto.randomUUID();
  await seedOrgUsers(local, {
    members: [{ orgId, role: "admin", userId: adminId }],
    orgs: [orgId],
  });

  const audience = await createAudience({
    actorUserId: adminId,
    orgId,
    payload: { name: "Chunked Recipients Audience" },
  });
  const template = await createTemplate({
    actorUserId: adminId,
    orgId,
    payload: {
      html: "<p>Hello</p>",
      name: "Chunked Template",
      subject: "Hello",
      text: "Hello",
    },
  });
  await publishTemplate({
    actorUserId: adminId,
    orgId,
    templateId: template.id,
  });

  const broadcastId = crypto.randomUUID();
  const now = new Date("2026-10-01T00:00:00.000Z");
  await db.insert(broadcasts).values({
    createdAt: now,
    environment: "test",
    from: "Sender <sender@example.com>",
    id: broadcastId,
    name: "Large Recipient List",
    orgId,
    sourceAudienceId: audience.id,
    sourceTemplateId: template.id,
    status: "completed",
    templateName: template.name,
    templateSubject: template.subject,
    templateText: "Hello",
    updatedAt: now,
  });

  const firstMessageId = crypto.randomUUID();
  const lastMessageId = crypto.randomUUID();
  const firstEmail = "recipient-000@example.net";
  const lastEmail = "recipient-519@example.net";

  await db.insert(messages).values([
    {
      createdAt: now,
      from: "sender@example.com",
      id: firstMessageId,
      orgId,
      sentAt: now,
      status: "sent",
      subject: "Hello",
      textBody: "Hello",
      to: [firstEmail],
    },
    {
      createdAt: now,
      from: "sender@example.com",
      id: lastMessageId,
      orgId,
      sentAt: now,
      status: "sent",
      subject: "Hello",
      textBody: "Hello",
      to: [lastEmail],
    },
  ]);

  await db.insert(events).values([
    { createdAt: now, data: {}, messageId: firstMessageId, type: "delivered" },
    { createdAt: now, data: {}, messageId: lastMessageId, type: "delivered" },
    { createdAt: new Date(now.getTime() + 1_000), data: {}, messageId: lastMessageId, type: "opened" },
  ]);
  await db.insert(emailSuppressions).values({
    createdAt: now,
    email: lastEmail,
    orgId,
    reason: "unsubscribed",
    updatedAt: now,
  });

  // Insert 520 recipient rows in small batches to stay under D1's 100-param limit.
  for (let start = 0; start < 520; start += 10) {
    const slice = Array.from({ length: Math.min(10, 520 - start) }, (_, offset) => {
      const idx = start + offset;
      const email = `recipient-${String(idx).padStart(3, "0")}@example.net`;
      return {
        broadcastId,
        createdAt: now,
        email,
        messageId: idx === 0 ? firstMessageId : idx === 519 ? lastMessageId : null,
        position: idx + 1,
        status: idx === 0 || idx === 519 ? ("queued" as const) : ("suppressed" as const),
        updatedAt: now,
      };
    });
    await db.insert(broadcastRecipients).values(slice);
  }

  const opened = await listBroadcastRecipients({
    actorUserId: adminId,
    broadcastId,
    limit: 50,
    orgId,
    type: "opened",
  });
  expect(opened).toHaveLength(1);
  expect(opened[0]?.email).toBe(lastEmail);
  expect(opened[0]?.unsubscribed).toBe(true);
  expect(opened[0]?.openedAt?.toISOString()).toBe("2026-10-01T00:00:01.000Z");

  const delivered = await listBroadcastRecipients({
    actorUserId: adminId,
    broadcastId,
    limit: 50,
    orgId,
    type: "delivered",
  });
  expect(delivered.map((r) => r.email)).toEqual([firstEmail, lastEmail]);
});
