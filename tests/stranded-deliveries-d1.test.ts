/** Mail that a Worker handed over, or was about to, before it vanished. */
import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { eq } from "drizzle-orm";
import type { LocalDatabase } from "../src/db/local";
import { broadcastRecipients, emailSuppressions, events, messages, orgs } from "../src/db/schema";
import { createAudience, importContacts } from "../src/lib/audiences";
import { createAwsSesAdapter } from "../src/lib/aws-ses-adapter";
import { queueBroadcastTestEmail } from "../src/lib/broadcast-test-send";
import { createBroadcast, getBroadcast, processBroadcastJob } from "../src/lib/broadcasts";
import { setJobQueueProducer, type JobMessage } from "../src/lib/job-queue";
import { queueEmail } from "../src/lib/messages";
import { ingestVerifiedOutboundProviderEvent } from "../src/lib/outbound-provider-events";
import { postgresWorkerStore as store } from "../src/lib/postgres-worker-store";
import { createTemplate, publishTemplate } from "../src/lib/templates";
import { MAX_DELIVERY_ATTEMPTS, processNextMessage } from "../src/lib/worker-core";
import { reconcile, runJob } from "../worker/jobs";
import { installD1TestDatabase } from "./d1-test-helpers";
import { seedMember, seedOrg, seedVerifiedDomain } from "./helpers/d1-seed";

const MINUTE = 60_000;
const START = Date.parse("2026-12-01T00:00:00Z");
const environment = {
  PAPERBOY_CLOUDFLARE_EMAIL_SENDER_DOMAINS: "shop.example.com",
  PAPERBOY_LIVE_RATE_LIMIT_PER_MINUTE: "100000",
  PAPERBOY_PUBLIC_URL: "https://paperboy.example.com",
  PAPERBOY_TEST_RATE_LIMIT_PER_MINUTE: "200000",
  PAPERBOY_UNSUBSCRIBE_SIGNING_KEY: Buffer.alloc(32, 7).toString("base64"),
};
const original = {
  consoleError: console.error,
  environment: Object.keys(environment).map((name) => [name, process.env[name]] as const),
  setTimeout: globalThis.setTimeout,
};
const worker = globalThis as { __PAPERBOY_ENV__?: unknown };
let local: LocalDatabase;
let orgId: string;
let mailed: string[];
let jobs: JobMessage[];
beforeEach(async () => {
  Object.assign(process.env, environment);
  // Faults are logged by design, and retries should not take real time.
  console.error = () => {};
  globalThis.setTimeout = ((run: () => void) => original.setTimeout(run, 0)) as typeof setTimeout;
  setSystemTime(new Date(START));
  local = installD1TestDatabase();
  mailed = [];
  jobs = [];
  worker.__PAPERBOY_ENV__ = {
    EMAIL: {
      send: async ({ to }: { to: unknown[] }) => {
        mailed.push(String(to[0]));
        return { messageId: `accepted-${mailed.length}` };
      },
    },
  };
  setJobQueueProducer({ send: async (body) => void jobs.push(body) });
  orgId = await seedOrg(local.db);
  await seedVerifiedDomain(local.db, orgId, "shop.example.com");
  await local.db.update(orgs).set({ outboundProvider: "cloudflare-email" }).where(eq(orgs.id, orgId));
});
afterEach(() => {
  for (const [name, value] of original.environment) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  console.error = original.consoleError;
  globalThis.setTimeout = original.setTimeout;
  setJobQueueProducer(null);
  delete worker.__PAPERBOY_ENV__;
  setSystemTime();
  local.close();
});

const queue = async (to: string, environmentName: "live" | "test" = "live") =>
  (
    await queueEmail({
      payload: { from: "a@shop.example.com", subject: "Hello", text: "Hello ".repeat(50), to },
      principal: { actorUserId: null, apiKeyId: null, environment: environmentName, orgId, scopes: null },
    })
  ).id;

test("an email whose Workers all vanish is given up, not sent for ever", async () => {
  const id = await queue("ann@example.net");
  let handedOver = 0;
  for (let run = 0; run < 20; run += 1) {
    setSystemTime(new Date(START + run * 6 * MINUTE));
    await processNextMessage({
      adapter: {
        name: "test",
        send: async () => {
          handedOver += 1;
          return { providerMessageId: "accepted" };
        },
      },
      deliveryModes: ["live"],
      messageId: id,
      sleep: async () => {},
      store: {
        ...store,
        markSent: async () => {
          throw new Error("The Worker is gone.");
        },
      },
      workerId: `worker-${run}`,
    }).catch(() => {});
  }
  expect(handedOver).toBe(MAX_DELIVERY_ATTEMPTS);
  const [row] = await local.db.select().from(messages);
  expect(row).toMatchObject({ lastErrorCode: "delivery_unconfirmed", status: "failed" });
  expect(row.failureReason).toContain("may have been delivered");
});

test("a full database does not mail the same people over and over", async () => {
  const { page_count: pages } = local.sqlite.query("pragma page_count").get() as { page_count: number };
  local.sqlite.exec(`pragma max_page_count = ${pages + 40}`);
  let refused = "";
  for (let reader = 0; reader < 2_000 && !refused; reader += 1) {
    await queue(`reader${reader}@example.net`).catch((error: Error) => {
      refused = String((error.cause as Error)?.message ?? error.message);
    });
  }
  expect(refused).toContain("SQLITE_FULL");
  for (let minute = 0; minute <= 60; minute += 1) {
    setSystemTime(new Date(START + minute * MINUTE));
    await reconcile().catch(() => {});
    for (const job of jobs.splice(0)) await runJob(job).catch(() => {});
  }
  expect(mailed.length).toBeGreaterThan(10);
  expect(new Set(mailed).size).toBe(mailed.length);
  const rows = await local.db.select({ id: messages.id, status: messages.status }).from(messages);
  expect(rows.filter(({ status }) => status !== "sent")).toEqual([]);
  // There was no room for all of the events, which is what used to go wrong.
  const delivered = await local.db.select().from(events).where(eq(events.type, "delivered"));
  expect(delivered.length).toBeLessThan(rows.length);
});

test("a test email is not taken for the broadcast when a Worker vanishes", async () => {
  const actor = { actorUserId: await seedMember(local.db, [orgId], undefined, "owner"), orgId };
  const audience = await createAudience({ ...actor, payload: { name: "Readers" } });
  await importContacts({ ...actor, audienceId: audience.id, csv: "email\nowner@example.net" });
  const { id: templateId } = await createTemplate({
    ...actor,
    payload: { name: "News", subject: "News", text: "News" },
  });
  await publishTemplate({ ...actor, templateId });
  const { id } = await createBroadcast({
    payload: {
      audience_id: audience.id,
      from: "news@shop.example.com",
      name: "News",
      scheduled_for: new Date(START + 60 * MINUTE).toISOString(),
      template_id: templateId,
    },
    principal: { ...actor, apiKeyId: null, environment: "live", scopes: null },
  });
  await queueBroadcastTestEmail(
    { ...actor, broadcastId: id, subject: "[Test] News", to: "owner@example.net" },
    { authorize: async () => {}, loadBroadcast: getBroadcast, queue: queueEmail },
  );
  setSystemTime(new Date(START + 60 * MINUTE));
  // It vanishes between taking the recipient and queueing the email.
  const vanishing = async () => {
    throw new Error("The Worker is gone.");
  };
  await processBroadcastJob({ broadcastId: id, orgId }, { queue: vanishing }).catch(() => {});
  setSystemTime(new Date(START + 66 * MINUTE));
  await processBroadcastJob({ broadcastId: id, orgId });

  const [recipient] = await local.db.select().from(broadcastRecipients);
  const sent = await local.db.select().from(messages);
  expect(sent.map(({ subject }) => subject).toSorted()).toEqual(["News", "[Test] News"]);
  expect(sent.find(({ id: messageId }) => messageId === recipient.messageId)?.subject).toBe("News");
});

for (const copy of [1, 2]) {
  test(`a complaint about copy ${copy} of an email that SES accepted twice counts`, async () => {
    const id = await queue("ann@example.net", "test");
    await local.db
      .update(messages)
      .set({ deliveryMode: "live", environment: "live", outboundProvider: "aws-ses" })
      .where(eq(messages.id, id));
    let accepted = 0;
    const ses = createAwsSesAdapter({
      client: {
        send: async () => {
          accepted += 1;
          // SES has the first copy, but its answer never arrives.
          if (accepted === 1) throw new Error("socket hang up");
          return { MessageId: `ses-${accepted}` };
        },
      },
      configuration: {
        configurationSetName: "events",
        credentials: { kind: "default-chain" },
        region: "ap-southeast-2",
      } as never,
    });
    const adapter = { name: "aws-ses", send: ses.send };
    const deliver = (workerId: string) =>
      processNextMessage({ adapter, deliveryModes: ["live"], messageId: id, store, workerId });
    expect(await deliver("first")).toMatchObject({ state: "retry" });
    setSystemTime(new Date(START + 2 * MINUTE));
    expect(await deliver("second")).toMatchObject({ state: "sent" });

    const timestamp = new Date().toISOString();
    await ingestVerifiedOutboundProviderEvent({
      orgId,
      payload: {
        complaint: { complainedRecipients: [{ emailAddress: "ann@example.net" }], feedbackId: "f", timestamp },
        eventType: "Complaint",
        mail: { messageId: `ses-${copy}`, tags: { paperboy_message_id: [id] }, timestamp },
      },
      provider: "aws-ses",
    });
    const suppressed = await local.db.select().from(emailSuppressions);
    expect(suppressed.map(({ email, reason }) => [email, reason])).toEqual([["ann@example.net", "complained"]]);
  });
}
