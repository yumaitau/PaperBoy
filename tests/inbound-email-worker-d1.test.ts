import { afterEach, beforeEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { installTestDatabase, type LocalDatabase } from "../src/db/local";
import {
  receivedEmails,
  webhookDeliveries,
  webhookEndpoints,
} from "../src/db/schema";
import { MAX_INBOUND_RAW_BYTES } from "../src/lib/inbound-core";
import { setJobQueueProducer, type JobMessage } from "../src/lib/job-queue";
import {
  handleInboundEmail,
  type InboundEmailMessage,
} from "../worker/inbound-email";
import {
  seedOrg,
  seedVerifiedDomain,
  withLiveSmtpProvider,
} from "./helpers/d1-seed";

let local: LocalDatabase;
let restoreSmtp: () => void;
let sent: JobMessage[];
beforeEach(() => {
  local = installTestDatabase();
  restoreSmtp = withLiveSmtpProvider();
  sent = [];
  setJobQueueProducer({
    send: async (body) => {
      sent.push(body);
    },
  });
});
afterEach(() => {
  setJobQueueProducer(null);
  restoreSmtp();
  local.close();
});

/** A stand-in for the Workers ForwardableEmailMessage. */
function fakeMessage(raw: string, to: string, rawSize?: number) {
  const bytes = new TextEncoder().encode(raw);
  let streamRead = false;
  const rejections: string[] = [];
  const message: InboundEmailMessage = {
    get raw() {
      streamRead = true;
      return new Response(bytes).body as ReadableStream<Uint8Array>;
    },
    rawSize: rawSize ?? bytes.byteLength,
    setReject: (reason) => {
      rejections.push(reason);
    },
    to,
  };
  return { message, rejections, streamRead: () => streamRead };
}

function mime(to: string, extra: string[] = []) {
  return [
    "From: sender@example.org",
    `To: ${to}`,
    "Subject: Hello",
    `Message-ID: <${crypto.randomUUID()}@example.org>`,
    ...extra,
    "Content-Type: text/plain",
    "",
    "Hello",
  ].join("\r\n");
}

test("oversize mail is rejected before the stream is read", async () => {
  const { message, rejections, streamRead } = fakeMessage(
    mime("a@example.net"),
    "a@example.net",
    MAX_INBOUND_RAW_BYTES + 1,
  );
  await handleInboundEmail(message);
  expect(rejections).toEqual([
    "Message exceeds the PaperBoy inbound size limit.",
  ]);
  expect(streamRead()).toBe(false);
  expect(await local.db.select().from(receivedEmails)).toHaveLength(0);
});

test("unknown recipients are rejected before the stream is read", async () => {
  const { message, rejections, streamRead } = fakeMessage(
    mime("nobody@unowned.example.org"),
    "nobody@unowned.example.org",
  );
  await handleInboundEmail(message);
  expect(rejections).toEqual(["Unknown recipient."]);
  expect(streamRead()).toBe(false);
  expect(await local.db.select().from(receivedEmails)).toHaveLength(0);
});

test("bounces and auto-replies are accepted and dropped", async () => {
  const orgId = await seedOrg(local.db);
  const domain = `${orgId}.example.net`;
  await seedVerifiedDomain(local.db, orgId, domain);
  for (const extra of [
    ["Auto-Submitted: auto-replied"],
    ["X-Failed-Recipients: x@example.org"],
  ]) {
    const { message, rejections } = fakeMessage(
      mime(`in@${domain}`, extra),
      `in@${domain}`,
    );
    await handleInboundEmail(message);
    expect(rejections).toEqual([]);
  }
  expect(await local.db.select().from(receivedEmails)).toHaveLength(0);
});

test("a routed message is stored as live mail and its webhook is dispatched", async () => {
  const orgId = await seedOrg(local.db);
  const domain = `${orgId}.example.net`;
  const domainId = await seedVerifiedDomain(local.db, orgId, domain);
  await local.db.insert(webhookEndpoints).values({
    encryptedSecret: "integration-only-secret-placeholder-32",
    orgId,
    url: "https://hooks.example.com/in",
  });
  const { message, rejections } = fakeMessage(
    mime(`in@${domain}`),
    `IN@${domain}`,
  );
  await handleInboundEmail(message);
  expect(rejections).toEqual([]);
  const rows = await local.db
    .select()
    .from(receivedEmails)
    .where(eq(receivedEmails.orgId, orgId));
  expect(rows).toHaveLength(1);
  expect(rows[0].environment).toBe("live");
  expect(rows[0].domainId).toBe(domainId);
  expect(rows[0].to).toEqual([`in@${domain}`]);
  const [delivery] = await local.db.select().from(webhookDeliveries);
  expect(delivery.receivedEmailId).toBe(rows[0].id);
  expect(sent).toEqual([{ deliveryId: delivery.id, kind: "webhook" }]);
});

test("stream exceeding the size limit is rejected and cancelled even if rawSize is understated", async () => {
  const orgId = await seedOrg(local.db);
  const domain = `${orgId}.example.net`;
  await seedVerifiedDomain(local.db, orgId, domain);
  let cancelled = false;
  let chunksPulled = 0;
  const chunk = new Uint8Array(256 * 1024);
  const rejections: string[] = [];
  const message: InboundEmailMessage = {
    raw: new ReadableStream<Uint8Array>({
      pull(controller) {
        chunksPulled += 1;
        controller.enqueue(chunk);
      },
      cancel() {
        cancelled = true;
      },
    }),
    rawSize: 100, // understated metadata
    setReject: (reason) => rejections.push(reason),
    to: `in@${domain}`,
  };

  await handleInboundEmail(message);
  expect(rejections).toEqual([
    "Message exceeds the PaperBoy inbound size limit.",
  ]);
  expect(cancelled).toBe(true);
  expect(chunksPulled).toBeLessThanOrEqual(10);
  expect(await local.db.select().from(receivedEmails)).toHaveLength(0);
});

test("permanently malformed mail is rejected instead of throwing a 4xx retry", async () => {
  const orgId = await seedOrg(local.db);
  const domain = `${orgId}.example.net`;
  await seedVerifiedDomain(local.db, orgId, domain);
  const { message, rejections } = fakeMessage(
    "From: sender@example.org\r\nTo: in@" + domain + "\r\n\r\n",
    `<in@${domain}>`,
  );

  await handleInboundEmail(message);
  expect(rejections).toEqual([
    "Message could not be accepted as valid RFC 822 mail.",
  ]);
  expect(await local.db.select().from(receivedEmails)).toHaveLength(0);
});

test("angle-bracketed envelope addresses route and slow webhook dispatches flush before return", async () => {
  const orgId = await seedOrg(local.db);
  const domain = `${orgId}.example.net`;
  await seedVerifiedDomain(local.db, orgId, domain);
  await local.db.insert(webhookEndpoints).values({
    encryptedSecret: "integration-only-secret-placeholder-32",
    orgId,
    url: "https://hooks.example.com/slow",
  });
  setJobQueueProducer({
    send: async (body) => {
      await new Promise((resolve) => setTimeout(resolve, 25));
      sent.push(body);
    },
  });

  const { message, rejections } = fakeMessage(
    mime(`in@${domain}`),
    `<IN@${domain}>`,
  );
  await handleInboundEmail(message);
  expect(rejections).toEqual([]);
  // Slow queue dispatch must already have completed before handleInboundEmail resolved.
  expect(sent).toHaveLength(1);
  expect(sent[0]?.kind).toBe("webhook");
});

test("malformed envelope recipient is rejected without querying D1 or reading the stream", async () => {
  let queried = false;
  const originalSelect = local.db.select;
  (local.db as { select: unknown }).select = function (...args: unknown[]) {
    queried = true;
    return (originalSelect as (...a: unknown[]) => unknown).apply(this, args);
  };
  try {
    const { message, rejections, streamRead } = fakeMessage(
      mime("a@example.net"),
      "not-an-address\r\ninjected",
    );
    await handleInboundEmail(message);
    expect(rejections).toEqual(["Unknown recipient."]);
    expect(streamRead()).toBe(false);
    expect(queried).toBe(false);
  } finally {
    (local.db as { select: unknown }).select = originalSelect;
  }
});

test("non-finite or negative rawSize is rejected before touching the lazy raw stream", async () => {
  for (const rawSize of [Number.NaN, Number.POSITIVE_INFINITY, -1]) {
    const { message, rejections, streamRead } = fakeMessage(
      mime("a@example.net"),
      "a@example.net",
      rawSize,
    );
    await handleInboundEmail(message);
    expect(rejections).toEqual([
      "Message exceeds the PaperBoy inbound size limit.",
    ]);
    expect(streamRead()).toBe(false);
  }
});

test("mid-stream read error cancels the inbound reader before propagating", async () => {
  const orgId = await seedOrg(local.db);
  const domain = `${orgId}.example.net`;
  await seedVerifiedDomain(local.db, orgId, domain);
  let cancelled = false;
  let released = false;
  const message: InboundEmailMessage = {
    raw: {
      getReader: () => ({
        cancel: async () => {
          cancelled = true;
        },
        read: async () => {
          throw new Error("transient stream reset");
        },
        releaseLock: () => {
          released = true;
        },
      }),
    } as unknown as ReadableStream<Uint8Array>,
    rawSize: 64,
    setReject: () => {},
    to: `in@${domain}`,
  };

  await expect(handleInboundEmail(message)).rejects.toThrow(
    "transient stream reset",
  );
  expect(cancelled).toBe(true);
  expect(released).toBe(true);
});
