import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { and, eq } from "drizzle-orm";
import type { LocalDatabase } from "../src/db/local";
import {
  apiKeys,
  broadcastRecipients,
  broadcasts,
  emailSuppressions,
  messages,
} from "../src/db/schema";
import { createAudience, createContact, deleteContact } from "../src/lib/audiences";
import {
  cancelBroadcast,
  createBroadcast,
  getBroadcast,
  listBroadcasts,
  pauseBroadcast,
  processBroadcastJob,
  resumeBroadcast,
  updateScheduledBroadcast,
  type BroadcastQueue,
} from "../src/lib/broadcasts";
import { shownBroadcastStatus } from "../src/lib/broadcast-core";
import { DomainError } from "../src/lib/domain-core";
import { OpenTrackingConfigurationError } from "../src/lib/open-tracking-core";
import { OutboundProviderConfigurationError } from "../src/lib/outbound-provider-configuration";
import {
  flushJobDispatches,
  setJobQueueProducer,
  type JobMessage,
} from "../src/lib/job-queue";
import { RateLimitConfigurationError, RateLimitError } from "../src/lib/rate-limit-core";
import { createTemplate, publishTemplate } from "../src/lib/templates";
import {
  installD1TestDatabase,
  leaseHonouringQueue,
  seedOrgUsers,
} from "./d1-test-helpers";

const start = new Date("2030-01-01T00:00:00Z");
const expired = new Date(start.getTime() + 6 * 60_000);

let local: LocalDatabase;
let dispatched: JobMessage[];

beforeEach(() => {
  local = installD1TestDatabase();
  dispatched = [];
  setJobQueueProducer({ send: async (body) => void dispatched.push(body) });
});
afterEach(() => {
  setJobQueueProducer(null);
  local.close();
});

async function fixture(api: boolean) {
  const { db } = local;
  const orgId = crypto.randomUUID();
  const actorUserId = crypto.randomUUID();
  const apiKeyId = api ? crypto.randomUUID() : null;
  const broadcastId = crypto.randomUUID();
  const recipientId = crypto.randomUUID();
  const payload = {
    from: "news@example.org",
    subject: "Recovery",
    tags: [{ name: "broadcast_id", value: broadcastId }],
    text: "Hello",
    to: ["reader@example.net"],
  };
  await seedOrgUsers(local, {
    members: [{ orgId, role: "admin", userId: actorUserId }],
    orgs: [orgId],
  });
  if (apiKeyId) {
    await db.insert(apiKeys).values({
      createdByUserId: actorUserId,
      environment: "test",
      id: apiKeyId,
      keyHash: crypto.randomUUID(),
      keyId: crypto.randomUUID(),
      name: "test",
      orgId,
    });
  }
  await db.insert(broadcasts).values({
    apiKeyId,
    createdByUserId: actorUserId,
    environment: "test",
    from: payload.from,
    id: broadcastId,
    name: "Recovery",
    orgId,
    status: "running",
    templateName: "Recovery",
    templateSubject: payload.subject,
    templateText: payload.text,
  });
  await db
    .insert(broadcastRecipients)
    .values({ broadcastId, email: payload.to[0], id: recipientId, position: 0 });

  const queueEmail = leaseHonouringQueue(local);
  const read = async () =>
    (await db.select().from(broadcastRecipients).where(eq(broadcastRecipients.id, recipientId)))[0]!;
  const queued = () => db.select().from(messages).where(eq(messages.orgId, orgId));
  const status = async () =>
    (await db.select().from(broadcasts).where(eq(broadcasts.id, broadcastId)))[0]!.status;
  return {
    assertComplete: async () => {
      expect((await read()).status).toBe("queued");
      const rows = await queued();
      expect(rows).toHaveLength(1);
      expect((await read()).messageId).toBe(rows[0]!.id);
      expect(await status()).toBe("completed");
    },
    broadcastId,
    orgId,
    payload,
    principal: { actorUserId, apiKeyId, environment: "test" as const, orgId, scopes: null },
    process: (dependencies: { now: () => Date; queue?: BroadcastQueue }) =>
      processBroadcastJob(
        { broadcastId, orgId },
        { queue: queueEmail, ...dependencies },
      ),
    queueEmail,
    queued,
    read,
    recipientId,
    status,
  };
}

for (const api of [false, true]) {
  const kind = api ? "API-key" : "console";

  describe(kind, () => {
    test("a failed suppression lookup leaves the recipient free to retry at once", async () => {
      const f = await fixture(api);
      const select = local.db.select;
      let injected = false;
      (local.db as { select: unknown }).select = function (
        this: unknown,
        ...args: Parameters<typeof select>
      ) {
        const query = select.apply(this, args);
        const from = query.from;
        query.from = function (this: unknown, table: unknown) {
          if (!injected && table === emailSuppressions) {
            injected = true;
            throw new Error("injected lookup failure");
          }
          return from.call(this, table as never);
        } as typeof from;
        return query;
      } as typeof select;
      try {
        await expect(f.process({ now: () => start })).rejects.toThrow(
          /injected lookup failure/,
        );
      } finally {
        (local.db as { select: unknown }).select = select;
      }
      // The claim commits with the lookup, so a failure cannot strand a lease.
      expect((await f.read()).status).toBe("pending");
      await Promise.all([
        f.process({ now: () => start }),
        f.process({ now: () => start }),
      ]);
      await f.assertComplete();
    });

    test("an active claim is not stolen, and is recovered once its lease expires", async () => {
      const f = await fixture(api);
      await expect(
        f.process({
          now: () => start,
          queue: async () => {
            throw new Error("injected queue failure");
          },
        }),
      ).rejects.toThrow(/injected queue failure/);
      expect((await f.read()).status).toBe("processing");
      await f.process({ now: () => new Date(start.getTime() + 60_000) });
      expect(await f.queued()).toHaveLength(0);
      await Promise.all([
        f.process({ now: () => expired }),
        f.process({ now: () => expired }),
      ]);
      await f.assertComplete();
    });

    test("queue commit survives a lost result beyond the API idempotency window", async () => {
      const f = await fixture(api);
      await expect(
        f.process({
          now: () => start,
          queue: async (input) => {
            await f.queueEmail(input);
            throw new Error("lost result after commit");
          },
        }),
      ).rejects.toThrow(/lost result after commit/);
      const recipient = await f.read();
      expect(recipient.status).toBe("queued");
      expect(recipient.messageId).toBeTruthy();
      await local.db
        .update(messages)
        .set({ createdAt: new Date("2020-01-01T00:00:00Z") })
        .where(eq(messages.id, recipient.messageId!));
      await f.process({ now: () => new Date(start.getTime() + 48 * 60 * 60_000) });
      await f.assertComplete();
    });

    test("legacy unlinked queued recipients recover without sending again", async () => {
      const f = await fixture(api);
      const messageId = crypto.randomUUID();
      // A pre-link worker committed the message but never linked the recipient.
      await local.db.insert(messages).values({
        createdAt: new Date("2020-01-01T00:00:00Z"),
        deliveryMode: "test-sink",
        environment: "test",
        from: f.payload.from,
        id: messageId,
        nextAttemptAt: new Date("2020-01-01T00:00:00Z"),
        orgId: f.orgId,
        outboundProvider: "test-sink",
        subject: f.payload.subject,
        tags: [{ name: "other", value: "x" }, ...f.payload.tags],
        textBody: f.payload.text,
        to: f.payload.to,
      });
      await local.db
        .update(broadcastRecipients)
        .set({ status: "processing", updatedAt: start })
        .where(eq(broadcastRecipients.id, f.recipientId));
      await f.process({
        now: () => expired,
        queue: async () => {
          throw new Error("must reuse the existing message");
        },
      });
      await f.assertComplete();
      expect((await f.read()).messageId).toBe(messageId);
    });

    test("concurrent queue calls share one durable recipient message", async () => {
      const f = await fixture(api);
      await f.process({
        now: () => start,
        queue: async (input) => {
          const results = await Promise.all([f.queueEmail(input), f.queueEmail(input)]);
          expect(results[0]!.id).toBe(results[1]!.id);
          expect(results.filter((result) => result.replayed)).toHaveLength(1);
          return results[0]!;
        },
      });
      await f.assertComplete();
    });

    test("a stale rate-limit result cannot reschedule a completed reclaim", async () => {
      const f = await fixture(api);
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      let entered!: () => void;
      const ready = new Promise<void>((resolve) => (entered = resolve));
      const first = f.process({
        now: () => start,
        queue: async (input) => {
          await f.queueEmail(input);
          entered();
          await gate;
          throw new RateLimitError("test", 1, 60);
        },
      });
      await ready;
      try {
        await f.process({ now: () => expired });
      } finally {
        release();
      }
      await first;
      await f.assertComplete();
    });

    test("a late worker cannot enqueue or overwrite a reclaimed recipient", async () => {
      const f = await fixture(api);
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      let entered!: () => void;
      const ready = new Promise<void>((resolve) => (entered = resolve));
      const first = f.process({
        now: () => start,
        queue: async (input) => {
          entered();
          await gate;
          return f.queueEmail(input);
        },
      });
      // Bun's expect().rejects waits synchronously, so capture the outcome instead.
      const rejected = first.then(
        () => {
          throw new Error("the late worker must be rejected");
        },
        (error: Error) => expect(error.message).toMatch(/lease is no longer current/),
      );
      await ready;
      let releaseSecond!: () => void;
      const secondGate = new Promise<void>((resolve) => (releaseSecond = resolve));
      let secondEntered!: () => void;
      const secondReady = new Promise<void>((resolve) => (secondEntered = resolve));
      const second = f.process({
        now: () => expired,
        queue: async (input) => {
          secondEntered();
          await secondGate;
          return f.queueEmail(input);
        },
      });
      await secondReady;
      release();
      try {
        await rejected;
      } finally {
        releaseSecond();
      }
      await second;
      await f.assertComplete();
    });
  });
}

test("broadcast message creation rolls back if its durable recipient link cannot commit", async () => {
  const f = await fixture(false);
  local.sqlite.exec(`
    create trigger paperboy_broadcast_link_failure
    before update of message_id on broadcast_recipients
    when new.id = '${f.recipientId}' and new.message_id is not null
    begin select raise(abort, 'injected link failure'); end
  `);
  await expect(f.process({ now: () => start })).rejects.toThrow();
  expect(await f.queued()).toHaveLength(0);
  expect((await f.read()).messageId).toBeNull();
  expect((await f.read()).status).toBe("processing");
  local.sqlite.exec("drop trigger paperboy_broadcast_link_failure");
  await f.process({ now: () => expired });
  await f.assertComplete();
});

test("a rate-limited recipient reschedules the running broadcast", async () => {
  const f = await fixture(false);
  // Work due within a day goes straight to the queue.
  const begun = new Date();
  await f.process({
    now: () => begun,
    queue: async () => {
      throw new RateLimitError("test", 1, 30);
    },
  });
  expect((await f.read()).status).toBe("pending");
  expect(await f.status()).toBe("scheduled");
  const [row] = await local.db.select().from(broadcasts).where(eq(broadcasts.id, f.broadcastId));
  expect(row!.scheduledFor?.getTime()).toBe(begun.getTime() + 30_000);
  await flushJobDispatches();
  expect(dispatched).toContainEqual(expect.objectContaining({ broadcastId: f.broadcastId }));
});

test("large broadcasts insert in D1-sized chunks and process in bounded, re-dispatched slices", async () => {
  const orgId = crypto.randomUUID();
  const actorUserId = crypto.randomUUID();
  await seedOrgUsers(local, {
    members: [{ orgId, role: "admin", userId: actorUserId }],
    orgs: [orgId],
  });
  const { createAudience, importContacts } = await import("../src/lib/audiences");
  const { createTemplate, publishTemplate } = await import("../src/lib/templates");
  const audience = await createAudience({ actorUserId, orgId, payload: { name: "Big" } });
  const count = 1_234;
  const imported = await importContacts({
    actorUserId,
    audienceId: audience.id,
    csv: `email,name\n${Array.from({ length: count }, (_, i) => `r${i}@big.example,Reader ${i}`).join("\n")}`,
    orgId,
  });
  expect(imported.created).toBe(count);
  const template = await createTemplate({
    actorUserId,
    orgId,
    payload: { name: "Big", subject: "Hi {{name}}", text: "Hello {{name}}" },
  });
  await publishTemplate({ actorUserId, orgId, templateId: template.id });

  const broadcast = await createBroadcast({
    payload: {
      audience_id: audience.id,
      from: "news@example.org",
      name: "Big send",
      scheduled_for: new Date(Date.now() + 60_000).toISOString(),
      template_id: template.id,
    },
    principal: { actorUserId, apiKeyId: null, environment: "test", orgId, scopes: null },
  }, { unsubscribeUrl: (id) => `https://paperboy.test/unsubscribe?contact=${id}` });
  expect(broadcast.progress.total).toBe(count);
  expect(broadcast.progress.pending).toBe(count);
  const positions = await local.db
    .select({ position: broadcastRecipients.position })
    .from(broadcastRecipients)
    .where(eq(broadcastRecipients.broadcastId, broadcast.id));
  expect(new Set(positions.map((row) => row.position)).size).toBe(count);

  await local.db
    .update(broadcasts)
    .set({ status: "running" })
    .where(eq(broadcasts.id, broadcast.id));
  const queue = leaseHonouringQueue(local);
  dispatched = [];
  await processBroadcastJob(
    { broadcastId: broadcast.id, orgId },
    { maxRecipientsPerRun: 500, queue },
  );
  expect(queue.calls).toHaveLength(500);
  expect(dispatched).toEqual([
    { broadcastId: broadcast.id, kind: "broadcast", orgId },
  ]);
  // Positions are processed in order.
  const [first] = await local.db
    .select({ email: broadcastRecipients.email })
    .from(broadcastRecipients)
    .where(and(eq(broadcastRecipients.broadcastId, broadcast.id), eq(broadcastRecipients.position, 0)));
  expect((queue.calls[0]!.payload as { to: string[] }).to).toEqual([first!.email]);

  while (dispatched.length > 0) {
    dispatched = [];
    await processBroadcastJob(
      { broadcastId: broadcast.id, orgId },
      { maxRecipientsPerRun: 500, queue },
    );
  }
  expect(queue.calls).toHaveLength(count);
  const [done] = await local.db.select().from(broadcasts).where(eq(broadcasts.id, broadcast.id));
  expect(done!.status).toBe("completed");
});

test("narrowing an API key's scopes to remove broadcasts.create pauses an in-flight broadcast", async () => {
  const f = await fixture(true);
  // Narrow the API key so it only holds messages.read (not broadcasts.create).
  await local.db
    .update(apiKeys)
    .set({ scopes: ["messages.read"] })
    .where(eq(apiKeys.id, f.principal.apiKeyId!));

  await f.process({ now: () => start });
  expect(await f.status()).toBe("paused");
  expect((await f.read()).status).toBe("pending");
  expect(await f.queued()).toHaveLength(0);
  const { actorUserId } = f.principal;
  const seen = { actorUserId, broadcastId: f.broadcastId, orgId: f.orgId };
  expect((await getBroadcast(seen)).holdReason).toBe("sender_not_allowed");

  // Restoring broadcasts.create scope and resuming allows completion.
  await local.db
    .update(apiKeys)
    .set({ scopes: ["broadcasts.create", "messages.read"] })
    .where(eq(apiKeys.id, f.principal.apiKeyId!));
  await local.db
    .update(broadcasts)
    .set({ pausedAt: null, status: "running" })
    .where(eq(broadcasts.id, f.broadcastId));

  await f.process({ now: () => start });
  await f.assertComplete();
});

test("a broadcast that has reached anyone cannot be edited, or they would get it twice", async () => {
  const f = await fixture(true);
  await local.db
    .insert(broadcastRecipients)
    .values({ broadcastId: f.broadcastId, email: "second@example.net", position: 1 });
  const { actorUserId } = f.principal;
  const audience = await createAudience({ actorUserId, orgId: f.orgId, payload: { name: "Readers" } });
  for (const email of ["reader@example.net", "second@example.net"]) {
    await createContact({ actorUserId, audienceId: audience.id, orgId: f.orgId, payload: { email } });
  }
  const edit = () =>
    updateScheduledBroadcast(
      {
        actorUserId,
        broadcastId: f.broadcastId,
        orgId: f.orgId,
        payload: { audience_id: audience.id, subject: "Without the typo" },
      },
      { now: () => start, unsubscribeUrl: () => "https://paperboy.example/unsubscribe?token=t" },
    );

  // Between two windows of the rate limit a broadcast is "scheduled" again.
  await f.process({
    now: () => start,
    queue: async (input) => {
      if ((await f.queued()).length > 0) throw new RateLimitError("test", 1, 30);
      return f.queueEmail(input);
    },
  });
  expect(await f.status()).toBe("scheduled");
  expect(await f.queued()).toHaveLength(1);
  await expect(edit()).rejects.toMatchObject({ code: "INVALID_TRANSITION" });

  await f.process({ now: () => new Date(start.getTime() + 60_000) });
  expect(await f.status()).toBe("completed");
  expect((await f.queued()).map((message) => message.to[0]).sort()).toEqual([
    "reader@example.net",
    "second@example.net",
  ]);
});

test("a retried create with the same key makes one broadcast, however the retry arrives", async () => {
  const f = await fixture(true);
  const { actorUserId } = f.principal;
  const actor = { actorUserId, orgId: f.orgId };
  const audience = await createAudience({ ...actor, payload: { name: "Readers" } });
  const contact = await createContact({
    ...actor,
    audienceId: audience.id,
    payload: { email: "only@example.net" },
  });
  const template = await createTemplate({ ...actor, payload: { name: "T", subject: "S", text: "Hi" } });
  await publishTemplate({ ...actor, templateId: template.id });
  const payload = {
    audience_id: audience.id.toUpperCase(),
    from: "news@example.org",
    name: "Edition",
    template_id: template.id,
  };
  const create = (idempotencyKey?: string, changes = {}, principal = f.principal) =>
    createBroadcast(
      { idempotencyKey, payload: { ...payload, ...changes }, principal },
      { unsubscribeUrl: () => "https://paperboy.example/unsubscribe?token=t" },
    );
  const editions = () => local.db.select().from(broadcasts).where(eq(broadcasts.name, "Edition"));

  const together = await Promise.all(Array.from({ length: 5 }, () => create("edition-1")));
  expect(new Set(together.map(({ id }) => id)).size).toBe(1);
  expect(await editions()).toHaveLength(1);
  expect(await local.db.select().from(broadcastRecipients)).toHaveLength(2);

  // Later on the audience may have emptied and the broadcast may be done.
  await deleteContact({ ...actor, audienceId: audience.id, contactId: contact.id });
  await processBroadcastJob(
    { broadcastId: together[0]!.id, orgId: f.orgId },
    { queue: f.queueEmail },
  );
  expect(await create("edition-1")).toMatchObject({ id: together[0]!.id, status: "completed" });

  await expect(create("edition-1", { name: "Another" })).rejects.toMatchObject({
    code: "IDEMPOTENCY_CONFLICT",
  });
  // Another key, another caller, or no key at all is another broadcast.
  await createContact({ ...actor, audienceId: audience.id, payload: { email: "only@example.net" } });
  const others = [
    await create("edition-2"),
    await create("edition-1", {}, { ...f.principal, apiKeyId: null }),
    await create(),
    await create(),
  ];
  expect(new Set([together[0]!.id, ...others.map(({ id }) => id)]).size).toBe(5);
});

test("a refused sender domain pauses the broadcast instead of failing everyone left", async () => {
  const f = await fixture(true);
  await local.db.insert(broadcastRecipients).values(
    [1, 2, 3].map((position) => ({
      broadcastId: f.broadcastId,
      email: `later-${position}@example.net`,
      position,
    })),
  );
  const { actorUserId } = f.principal;
  const seen = { actorUserId, broadcastId: f.broadcastId, orgId: f.orgId };
  let refused = 0;
  const domainRefused: BroadcastQueue = async (input) => {
    if ((input.payload as { to: string[] }).to[0] === "later-1@example.net") {
      refused += 1;
      throw new DomainError("DOMAIN_NOT_VERIFIED");
    }
    return f.queueEmail(input);
  };

  await f.process({ now: () => start, queue: domainRefused });
  expect(refused).toBe(1);
  expect(await getBroadcast(seen)).toMatchObject({
    holdReason: "domain_not_verified",
    pausedAt: start,
    progress: { failed: 0, pending: 3, queued: 1 },
    status: "paused",
  });
  expect((await listBroadcasts(seen))[0]!.holdReason).toBe("domain_not_verified");
  // Nothing sends it again until somebody resumes it.
  await f.process({ now: () => expired });
  expect(await f.queued()).toHaveLength(1);

  // Resumed too early it pauses again; resumed once fixed it reaches the rest once each.
  await resumeBroadcast(seen, { now: () => start, queue: domainRefused });
  expect((await getBroadcast(seen)).holdReason).toBe("domain_not_verified");
  const done = await resumeBroadcast(seen, { now: () => start, queue: f.queueEmail });
  expect(done).toMatchObject({
    holdReason: null,
    progress: { failed: 0, pending: 0, queued: 4 },
    status: "completed",
  });
  expect(await f.queued()).toHaveLength(4);
});

test("a broadcast that has begun can be paused while it waits for the rate limit", async () => {
  const f = await fixture(true);
  await local.db
    .insert(broadcastRecipients)
    .values({ broadcastId: f.broadcastId, email: "second@example.net", position: 1 });
  const { actorUserId } = f.principal;
  const seen = { actorUserId, broadcastId: f.broadcastId, orgId: f.orgId };
  // Before it reaches anyone a scheduled broadcast can be edited or cancelled instead.
  await local.db
    .update(broadcasts)
    .set({ scheduledFor: start, status: "scheduled" })
    .where(eq(broadcasts.id, f.broadcastId));
  await expect(pauseBroadcast(seen)).rejects.toMatchObject({ code: "INVALID_TRANSITION" });

  await f.process({
    now: () => start,
    queue: async (input) => {
      if ((await f.queued()).length > 0) throw new RateLimitError("test", 1, 30);
      return f.queueEmail(input);
    },
  });
  const waiting = await getBroadcast(seen);
  expect(waiting).toMatchObject({ holdReason: null, status: "scheduled" });
  expect(shownBroadcastStatus(waiting)).toBe("running");

  expect((await pauseBroadcast(seen)).status).toBe("paused");
  await f.process({ now: () => expired });
  expect(await f.queued()).toHaveLength(1);
  const done = await resumeBroadcast(seen, { now: () => expired, queue: f.queueEmail });
  expect(done).toMatchObject({ progress: { queued: 2 }, status: "completed" });
  expect(await f.queued()).toHaveLength(2);
});

test("a fault in PaperBoy's own setup holds the broadcast, says so, and passes by itself", async () => {
  const log = spyOn(console, "error").mockImplementation(() => undefined);
  try {
    for (const fault of [
      new RateLimitConfigurationError(),
      new OpenTrackingConfigurationError(),
      new OutboundProviderConfigurationError("CREDENTIALS_MISSING", "aws-ses"),
      new OutboundProviderConfigurationError("CONNECTION_FAILED", "aws-ses"),
    ]) {
      const f = await fixture(true);
      const { actorUserId } = f.principal;
      const seen = { actorUserId, broadcastId: f.broadcastId, orgId: f.orgId };
      await f.process({
        now: () => start,
        queue: async () => {
          throw fault;
        },
      });
      const until = new Date(start.getTime() + 5 * 60_000);
      expect(await getBroadcast(seen)).toMatchObject({
        holdReason: "sending_unavailable",
        progress: { failed: 0, pending: 1 },
        scheduledFor: until,
        status: "scheduled",
      });
      expect(log.mock.lastCall?.[0]).toContain(fault.name);
      await f.process({ now: () => until });
      await f.assertComplete();
      expect((await getBroadcast(seen)).holdReason).toBeNull();
    }
  } finally {
    log.mockRestore();
  }
});

test("a cancel while the domain is being refused stays cancelled", async () => {
  const f = await fixture(true);
  const { actorUserId } = f.principal;
  await f.process({
    now: () => start,
    queue: async () => {
      await cancelBroadcast({ actorUserId, broadcastId: f.broadcastId, orgId: f.orgId });
      throw new DomainError("DOMAIN_NOT_VERIFIED");
    },
  });
  expect(await f.status()).toBe("cancelled");
  expect((await f.read()).status).toBe("cancelled");
});

test("claiming a recipient stays indexed and cheap however many were already sent", async () => {
  const f = await fixture(true);
  const [{ broadcastId: id }] = await local.db
    .select({ broadcastId: broadcastRecipients.broadcastId })
    .from(broadcastRecipients);
  await local.seed.insert(broadcastRecipients).values(
    Array.from({ length: 40 }, (_, index) => ({
      broadcastId: id,
      data: {},
      email: `later-${index}@example.net`,
      position: index + 1,
    })),
  );

  const statements: string[] = [];
  let roundTrips = 0;
  const query = local.sqlite.query.bind(local.sqlite);
  local.sqlite.query = ((source: string) => {
    statements.push(source);
    return query(source);
  }) as typeof local.sqlite.query;
  const batch = local.db.batch.bind(local.db);
  local.db.batch = (async (items: Parameters<typeof batch>[0]) => {
    roundTrips += 1;
    const before = statements.length;
    const results = await batch(items);
    batched += statements.length - before;
    return results;
  }) as unknown as typeof local.db.batch;
  let batched = 0;

  await processBroadcastJob(
    { broadcastId: f.broadcastId, orgId: f.orgId },
    { maxRecipientsPerRun: 20, now: () => start },
  );
  expect(await f.queued()).toHaveLength(20);
  const perRecipient = (roundTrips + statements.length - batched) / 20;
  // Claim read, claim, pre-checks, insert, and the webhook lookup.
  expect(perRecipient).toBeLessThanOrEqual(5.5);

  // An index on (broadcast, status, position) finds the next recipient directly;
  // the position index would walk every recipient already sent.
  const lookups = [...new Set(statements)].filter((source) =>
    source.includes('order by "broadcast_recipients"."position"'),
  );
  expect(lookups).toHaveLength(2);
  for (const lookup of lookups) {
    const plan = query(`explain query plan ${lookup}`).all() as { detail: string }[];
    expect(plan.map((step) => step.detail).join("; ")).toContain(
      "broadcast_recipients_broadcast_id_status_position_idx (broadcast_id=? AND status=?",
    );
  }
});
