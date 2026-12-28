/** Amazon SES as it behaves when something else goes wrong as well. */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import vectors from "./fixtures/providers/aws-sns-signatures.json";
import { installTestDatabase, type LocalDatabase } from "../src/db/local";
import { emailSuppressions, events, messages } from "../src/db/schema";
import { createAwsSesAdapter } from "../src/lib/aws-ses-adapter";
import { AwsSnsVerificationError, verifyAwsSnsEnvelope } from "../src/lib/aws-sns";
import { providerAwsSesConfiguration } from "../src/lib/outbound-provider-configuration";
import { ingestVerifiedOutboundProviderEvent } from "../src/lib/outbound-provider-events";
import { handleAwsSesSnsRequest } from "../src/lib/outbound-provider-sns-http";
import { seedOrg } from "./helpers/d1-seed";

let local: LocalDatabase;
beforeEach(() => {
  local = installTestDatabase();
});
afterEach(() => local.close());

/** Made up, and put together here so that no scan takes it for a real one. */
const keyId = (prefix: string) => `${prefix}${"PAPERBOYTEST".padEnd(16, "0")}`;
const KEY = { AWS_SES_ACCESS_KEY_ID: keyId("AKIA"), AWS_SES_SECRET_ACCESS_KEY: "s".repeat(40) };

/** What a report about mail to these people records, and whom it blocks. */
async function report(detail: Record<string, unknown>, to = ["reader@example.net"]) {
  const orgId = await seedOrg(local.db);
  const id = crypto.randomUUID();
  await local.db.insert(messages).values({
    deliveryMode: "live",
    environment: "live",
    from: "news@example.com",
    id,
    orgId,
    outboundProvider: "aws-ses",
    providerMessageId: "ses-1",
    sentAt: new Date(),
    status: "sent",
    subject: "News",
    textBody: "News",
    to,
  });
  const mail = { messageId: "ses-1", tags: { paperboy_message_id: [id] }, timestamp: new Date().toISOString() };
  await ingestVerifiedOutboundProviderEvent({
    orgId,
    payload: {
      Message: JSON.stringify({ ...detail, mail }),
      MessageId: crypto.randomUUID(),
      Type: "Notification",
    },
    provider: "aws-ses",
  }).catch((error: { code?: string }) => {
    if (error.code !== "INVALID_EVENT") throw error;
  });
  return {
    blocked: (await local.db.select().from(emailSuppressions)).map(({ email, reason }) => `${email} ${reason}`),
    recorded: (await local.db.select().from(events)).map(({ type }) => type),
  };
}
const bounce = (...addresses: string[]) => ({
  bounce: {
    bouncedRecipients: addresses.map((emailAddress) => ({ emailAddress })),
    bounceType: "Permanent",
    feedbackId: "f",
  },
  eventType: "Bounce",
});
const complaint = (complaintFeedbackType?: string) => ({
  complaint: {
    complainedRecipients: [{ emailAddress: "reader@example.net" }],
    ...(complaintFeedbackType && { complaintFeedbackType }),
    feedbackId: "f",
  },
  eventType: "Complaint",
});

test("mail that was forwarded and then bounced blocks whom it was sent to", async () => {
  expect(await report(bounce("reader@new-mailbox.example"))).toEqual({
    blocked: ["reader@example.net bounced"],
    recorded: ["bounced"],
  });
});

test("with several recipients nobody is blocked on a guess", async () => {
  expect(await report(bounce("reader@new-mailbox.example"), ["ann@example.net", "bob@example.net"])).toEqual({
    blocked: [],
    recorded: ["bounced"],
  });
});

test("taking mail out of the spam folder is no complaint", async () => {
  expect(await report(complaint("not-spam"))).toEqual({ blocked: [], recorded: [] });
});

test("any other complaint is one", async () => {
  expect(await report(complaint("abuse"))).toEqual({
    blocked: ["reader@example.net complained"],
    recorded: ["complained"],
  });
});

test("SNS is asked to try again only when AWS could not be reached", async () => {
  const envelope = vectors.envelopes.find(({ Type }) => Type === "Notification")!;
  const answer = async (verify: typeof verifyAwsSnsEnvelope) => {
    const { status } = await handleAwsSesSnsRequest(
      new Request("http://127.0.0.1/", { body: JSON.stringify(envelope), method: "POST" }),
      crypto.randomUUID(),
      {
        environment: { ...KEY, AWS_SES_REGION: envelope.TopicArn.split(":")[3], AWS_SES_SNS_TOPIC_ARN: envelope.TopicArn },
        verify,
      },
    );
    return status;
  };
  const busy = (async () => new Response("busy", { status: 503 })) as unknown as typeof fetch;
  expect(await answer((input) => verifyAwsSnsEnvelope({ ...input, fetcher: busy }))).toBe(503);
  for (const [code, status] of [["CONFIRMATION_FAILED", 503], ["INVALID_SIGNATURE", 403], ["TOPIC_MISMATCH", 403]] as const) {
    expect(await answer(async () => { throw new AwsSnsVerificationError(code); }), code).toBe(status);
  }
});

const message = {
  attachments: [],
  attemptCount: 1,
  deliveryMode: "live",
  from: "news@example.com",
  html: null,
  id: "11111111-1111-4111-8111-111111111111",
  orgId: "22222222-2222-4222-8222-222222222222",
  provider: "aws-ses",
  subject: "News",
  text: "News",
  to: ["reader@example.net"],
} as never;
const configuration = (environment: Record<string, string> = KEY) =>
  providerAwsSesConfiguration({ environment: { AWS_SES_REGION: "us-east-1", ...environment }, orgId: crypto.randomUUID() })!;

test("an answer that got lost does not send another copy straight away", async () => {
  let requests = 0;
  const server = createServer((request) => {
    request.resume().on("end", () => {
      requests += 1;
      request.socket.destroy();
    });
  });
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  const before = process.env.AWS_ENDPOINT_URL;
  process.env.AWS_ENDPOINT_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const adapter = createAwsSesAdapter({ configuration: configuration() });
    await expect(adapter.send(message)).rejects.toMatchObject({ retryable: true });
    adapter.close();
  } finally {
    server.close();
    if (before === undefined) delete process.env.AWS_ENDPOINT_URL;
    else process.env.AWS_ENDPOINT_URL = before;
  }
  expect(requests).toBe(1);
});

test("mail waits while the configuration set is missing, and says so", async () => {
  const missing = Object.assign(new Error("Configuration set <events> does not exist."), {
    $fault: "client",
    $metadata: { httpStatusCode: 404 },
    name: "NotFoundException",
  });
  const adapter = createAwsSesAdapter({
    client: { send: async () => { throw missing; } },
    configuration: configuration(),
  });
  await expect(adapter.send(message)).rejects.toMatchObject({
    reason: expect.stringContaining("configuration set does not exist"),
    retryable: true,
  });
});

test("a key for SES is never completed from the general one", () => {
  const general = { AWS_ACCESS_KEY_ID: keyId("ASIA"), AWS_SECRET_ACCESS_KEY: "g".repeat(40), AWS_SESSION_TOKEN: "general-session-token" };
  const used = (environment: Record<string, string>) => configuration(environment)?.credentials;
  expect(used({ ...general, ...KEY })).toEqual({
    credentials: { accessKeyId: KEY.AWS_SES_ACCESS_KEY_ID, secretAccessKey: KEY.AWS_SES_SECRET_ACCESS_KEY },
    kind: "access-key",
  });
  expect(used(general)).toMatchObject({ credentials: { sessionToken: "general-session-token" } });
  expect(() => used({ ...general, AWS_SES_ACCESS_KEY_ID: KEY.AWS_SES_ACCESS_KEY_ID })).toThrow();
});
