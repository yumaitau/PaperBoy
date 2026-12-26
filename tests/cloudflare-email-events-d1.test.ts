import { afterEach, beforeEach, expect, setSystemTime, spyOn, test } from "bun:test";
import { asc } from "drizzle-orm";
import { installTestDatabase, type LocalDatabase } from "../src/db/local";
import {
  emailSuppressions,
  events,
  messages,
  webhookDeliveries,
  webhookEndpoints,
} from "../src/db/schema";
import { setJobQueueProducer, type JobMessage } from "../src/lib/job-queue";
import { runJob } from "../worker/jobs";
import { seedOrg } from "./helpers/d1-seed";

const now = new Date("2026-12-26T03:00:00.000Z");
let local: LocalDatabase;
let orgId: string;
let jobs: JobMessage[];

beforeEach(async () => {
  setSystemTime(now);
  local = installTestDatabase();
  jobs = [];
  setJobQueueProducer({ send: async (job) => void jobs.push(job) });
  orgId = await seedOrg(local.db);
  await local.db.insert(webhookEndpoints).values({
    encryptedSecret: "integration-only-secret-placeholder-32",
    orgId,
    url: "https://hooks.example.com/events",
  });
});

afterEach(() => {
  setSystemTime();
  setJobQueueProducer(null);
  local.close();
});

async function sentMessage(providerMessageId: string, to = ["reader@example.net"]) {
  const [row] = await local.db
    .insert(messages)
    .values({
      deliveryMode: "live",
      environment: "live",
      from: "news@example.com",
      orgId,
      outboundProvider: "cloudflare-email",
      providerMessageId,
      sentAt: now,
      status: "sent",
      subject: "News",
      textBody: "News",
      to,
    })
    .returning({ id: messages.id });
  return row.id;
}

/** An event as a Queues subscription delivers it. */
function emailEvent(
  name: string,
  payload: Record<string, unknown> = {},
  metadata: Record<string, unknown> = {},
): JobMessage {
  return {
    metadata: {
      accountId: "account",
      eventSchemaVersion: 1,
      eventSubscriptionId: "subscription-1",
      eventTimestamp: "2026-12-26T02:59:30.000Z",
      ...metadata,
    },
    payload: {
      delivery: { smtpEnhancedStatusCode: "5.1.1", smtpResponse: "550 5.1.1 User unknown", status: name },
      eventId: `event-${name}`,
      messageId: "provider-1",
      recipient: "Reader@Example.net",
      sender: "news@example.com",
      subject: "Private subject",
      terminal: true,
      ...payload,
    },
    source: { domain: "example.com", type: "email.sending", zoneId: "zone" },
    type: `cf.email.sending.message.${name}`,
  } as unknown as JobMessage;
}

const HARD = { bounce: { classification: "permanent_failure", reason: "550 …", type: "hard" } };

test("a hard bounce is recorded, sent to webhooks, and stops further mail", async () => {
  const messageId = await sentMessage("provider-1");
  await runJob(emailEvent("bounced", HARD));

  const stored = await local.db.select().from(events);
  expect(stored).toHaveLength(1);
  expect(stored[0]).toMatchObject({
    createdAt: new Date("2026-12-26T02:59:30.000Z"),
    data: {
      bounce_subtype: "permanent_failure",
      bounce_type: "Permanent",
      status: "5.1.1",
      suppression_count: 1,
    },
    messageId,
    type: "bounced",
  });
  expect(JSON.stringify(stored[0].data)).not.toMatch(/example\.net|Private|User unknown/);
  expect(await local.db.select().from(emailSuppressions)).toMatchObject([
    { email: "reader@example.net", orgId, reason: "bounced" },
  ]);
  const deliveries = await local.db.select().from(webhookDeliveries);
  expect(deliveries).toHaveLength(1);
  expect(jobs).toEqual([{ deliveryId: deliveries[0].id, kind: "webhook" }]);

  // Queues deliver at least once, and a second subscription may repeat an event.
  await runJob(emailEvent("bounced", HARD));
  await runJob(emailEvent("bounced", HARD, { eventSubscriptionId: "subscription-2" }));
  expect(await local.db.select().from(events)).toHaveLength(1);
  expect(await local.db.select().from(webhookDeliveries)).toHaveLength(1);
});

test("only hard bounces and complaints suppress the address", async () => {
  await sentMessage("provider-1");
  await runJob(emailEvent("deferred", { bounce: { type: "soft" }, terminal: false }));
  await runJob(emailEvent("bounced", { bounce: { type: "soft" }, eventId: "retries-exhausted" }));
  await runJob(emailEvent("failed", { failure: { reason: "delivery_failed" } }));
  await runJob(emailEvent("rejected", { rejection: { party: "recipient", reason: "suppressed" } }));
  expect(await local.db.select().from(emailSuppressions)).toHaveLength(0);
  const stored = await local.db.select().from(events).orderBy(asc(events.sequence));
  expect(stored.map(({ data, type }) => [type, data.bounce_type, data.bounce_subtype])).toEqual([
    ["deferred", undefined, undefined],
    ["bounced", "Transient", undefined],
    ["bounced", "Undetermined", "delivery_failed"],
    ["bounced", "Undetermined", "suppressed"],
  ]);

  await runJob(emailEvent("complained", { complaint: { type: "abuse" } }));
  expect(await local.db.select().from(emailSuppressions)).toMatchObject([
    { email: "reader@example.net", reason: "complained" },
  ]);
});

test("the message is found whether or not its ID has angle brackets", async () => {
  await sentMessage("<bracketed@example.com>");
  await sentMessage("plain@example.com");
  await runJob(emailEvent("complained", { eventId: "a", messageId: "bracketed@example.com" }));
  await runJob(emailEvent("complained", { eventId: "b", messageId: "<plain@example.com>" }));
  expect(await local.db.select().from(events)).toHaveLength(2);
});

test("a bounce only suppresses someone the message was sent to", async () => {
  await sentMessage("provider-1", ["Ann <ann@example.net>", "bo@example.net"]);
  await runJob(emailEvent("bounced", { ...HARD, eventId: "1", recipient: "bo@example.net" }));
  await runJob(emailEvent("bounced", { ...HARD, eventId: "2", recipient: "stranger@example.net" }));
  expect((await local.db.select().from(emailSuppressions)).map(({ email }) => email)).toEqual([
    "bo@example.net",
  ]);
});

test("events that are early are retried, and foreign or malformed ones are dropped", async () => {
  // Cloudflare can report on a message before the send has been recorded.
  await expect(runJob(emailEvent("bounced", HARD))).rejects.toMatchObject({
    code: "MESSAGE_DELIVERY_PENDING",
  });
  await sentMessage("provider-1");
  await runJob(emailEvent("bounced", HARD));
  expect(await local.db.select().from(events)).toHaveLength(1);

  // Another application may send from the same domain.
  await runJob(
    emailEvent("bounced", { messageId: "not-ours" }, { eventTimestamp: "2026-12-26T02:50:00.000Z" }),
  );
  const consoleError = spyOn(console, "error").mockImplementation(() => {});
  await runJob(emailEvent("bounced", { messageId: 7 }));
  await runJob(emailEvent("bounced", { messageId: "a b" }));
  expect(consoleError).toHaveBeenCalledTimes(2);
  consoleError.mockRestore();
  await runJob(emailEvent("delivered"));
  await runJob(emailEvent("something-new"));
  expect(await local.db.select().from(events)).toHaveLength(1);
});

test("finding the message uses an index", () => {
  const plan = local.sqlite
    .query(
      `explain query plan select org_id from messages
       where provider_message_id in ('a', '<a>') and outbound_provider = 'cloudflare-email' limit 2`,
    )
    .all() as { detail: string }[];
  expect(plan.map(({ detail }) => detail).join()).toContain("messages_provider_message_id_idx");
});
