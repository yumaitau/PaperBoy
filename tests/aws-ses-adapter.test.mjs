import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { simpleParser } from "mailparser";
import {
  GetAccountCommand,
  ListEmailIdentitiesCommand,
  SendBulkEmailCommand,
  SendEmailCommand,
} from "@aws-sdk/client-sesv2";
import {
  AWS_SES_MESSAGE_ID_TAG,
  createAwsSesAdapter,
  mapAwsSesEvent,
} from "../src/lib/aws-ses-adapter.ts";
import { AWS_SES_MAX_INLINE_DELAY_MS } from "../src/lib/aws-ses-quota.ts";
import { OutboundDeliveryError } from "../src/lib/worker-core.ts";

const messageId = "11111111-1111-4111-8111-111111111111";
const orgId = "22222222-2222-4222-8222-222222222222";
const receivedAt = new Date("2026-08-24T01:06:00.000Z");
const configuration = {
  configurationSetName: "paperboy-events",
  credentials: {
    credentials: {
      accessKeyId: "TESTSESACCESSKEY01",
      secretAccessKey: "fixture-secret-access-key",
    },
    kind: "access-key",
  },
  region: "us-east-1",
  scope: "organization",
  snsTopicArn:
    "arn:aws:sns:us-east-1:123456789012:paperboy-ses-events",
};

async function fixture(name) {
  return JSON.parse(
    await readFile(
      new URL(`fixtures/providers/${name}.json`, import.meta.url),
      "utf8",
    ),
  );
}

function message(overrides = {}) {
  return {
    attemptCount: 1,
    attachments: [
      {
        content: Buffer.from("fixture attachment"),
        contentType: "text/plain",
        filename: "fixture.txt",
      },
    ],
    deliveryMode: "live",
    environment: "live",
    from: "PaperBoy <news@example.com>",
    html: "<p>SES fixture</p>",
    id: messageId,
    orgId,
    provider: "aws-ses",
    subject: "Amazon SES fixture",
    text: "SES fixture",
    to: ["reader@example.net"],
    ...overrides,
  };
}

test("SES v2 SendEmail submits lossless raw MIME and stores the provider ID", async () => {
  const commands = [];
  const sendResponse = await fixture("aws-ses-send");
  const adapter = createAwsSesAdapter({
    client: {
      async send(command) {
        commands.push(command);
        return sendResponse;
      },
    },
    configuration,
    now: () => new Date("2026-08-24T01:00:00.000Z"),
  });

  const result = await adapter.send(
    message({
      bcc: ["Hidden copy <Hidden@Example.NET>", "audit@example.org"],
      cc: ["Copy <Copy@Example.NET>"],
    }),
  );
  assert.deepEqual(result, { providerMessageId: sendResponse.MessageId });
  assert.equal(commands.length, 1);
  assert.ok(commands[0] instanceof SendEmailCommand);
  const input = commands[0].input;
  assert.equal(input.ConfigurationSetName, "paperboy-events");
  assert.equal(input.FromEmailAddress, "PaperBoy <news@example.com>");
  assert.deepEqual(input.Destination.ToAddresses, ["reader@example.net"]);
  assert.deepEqual(input.Destination.CcAddresses, ["copy@example.net"]);
  assert.deepEqual(input.Destination.BccAddresses, [
    "hidden@example.net", "audit@example.org",
  ]);
  assert.deepEqual(input.EmailTags, [
    { Name: AWS_SES_MESSAGE_ID_TAG, Value: messageId },
  ]);
  const raw = Buffer.from(input.Content.Raw.Data).toString("utf8");
  assert.match(
    raw,
    /X-PaperBoy-Message-ID: 11111111-1111-4111-8111-111111111111/i,
  );
  assert.match(raw, /filename=fixture\.txt/);
  assert.match(raw, /Amazon SES fixture/);
  const parsed = await simpleParser(input.Content.Raw.Data);
  assert.deepEqual(parsed.to.value.map(({ address }) => address), [
    "reader@example.net",
  ]);
  assert.deepEqual(parsed.cc.value.map(({ address }) => address.toLowerCase()), [
    "copy@example.net",
  ]);
  assert.equal(parsed.headers.has("bcc"), false);
  assert.doesNotMatch(raw, /^Bcc:/im);
  assert.doesNotMatch(raw, /hidden@example\.net|audit@example\.org/i);
});

test("SES v2 SendBulkEmail preserves input order and per-message tags", async () => {
  const commands = [];
  const bulkResponse = await fixture("aws-ses-bulk-send");
  const adapter = createAwsSesAdapter({
    client: {
      async send(command) {
        commands.push(command);
        return bulkResponse;
      },
    },
    configuration,
  });
  const secondId = "33333333-3333-4333-8333-333333333333";
  const results = await adapter.sendBatch([
    message(),
    message({
      id: secondId,
      subject: "Second subject with {{literal braces}}",
      text: "Second recipient body",
      to: ["second@example.net"],
    }),
  ]);

  assert.deepEqual(
    results.map((result) => result.providerMessageId),
    ["010001-ses-bulk-001", "010001-ses-bulk-002"],
  );
  assert.ok(commands[0] instanceof SendBulkEmailCommand);
  const input = commands[0].input;
  assert.equal(input.BulkEmailEntries.length, 2);
  assert.deepEqual(input.BulkEmailEntries[1].ReplacementTags, [
    { Name: AWS_SES_MESSAGE_ID_TAG, Value: secondId },
  ]);
  assert.deepEqual(input.BulkEmailEntries[1].Destination.ToAddresses, [
    "second@example.net",
  ]);
  const replacements = JSON.parse(
    input.BulkEmailEntries[1].ReplacementEmailContent.ReplacementTemplate
      .ReplacementTemplateData,
  );
  assert.equal(replacements.pb_subject, "Second subject with {{literal braces}}");
  assert.equal(input.DefaultContent.Template.Attachments[0].FileName, "fixture.txt");
});

test("SES connection tests surface regional sandbox state without credentials", async () => {
  const commands = [];
  const adapter = createAwsSesAdapter({
    client: {
      async send(command) {
        commands.push(command);
        return command instanceof GetAccountCommand
          ? {
              ProductionAccessEnabled: false,
              SendingEnabled: true,
            }
          : {
              EmailIdentities: [
                {
                  IdentityName: "NEWS.EXAMPLE.COM.",
                  IdentityType: "DOMAIN",
                  SendingEnabled: true,
                  VerificationStatus: "SUCCESS",
                },
                {
                  IdentityName: "mail.example.com",
                  IdentityType: "DOMAIN",
                  SendingEnabled: true,
                  VerificationStatus: "SUCCESS",
                },
                {
                  IdentityName: "pending.example",
                  IdentityType: "DOMAIN",
                  SendingEnabled: true,
                  VerificationStatus: "PENDING",
                },
                {
                  IdentityName: "sender@example.com",
                  IdentityType: "EMAIL_ADDRESS",
                  SendingEnabled: true,
                  VerificationStatus: "SUCCESS",
                },
              ],
            };
      },
    },
    configuration,
  });
  assert.deepEqual(await adapter.testConnection(), {
    accountMode: "sandbox",
    region: "us-east-1",
    sendingEnabled: true,
    verifiedDomains: ["mail.example.com", "news.example.com"],
  });
  assert.ok(commands[0] instanceof GetAccountCommand);
  assert.ok(commands[1] instanceof ListEmailIdentitiesCommand);
  assert.equal(JSON.stringify(await adapter.testConnection()).includes("secret"), false);
});

test("SES connection tests paginate every verified sending domain", async () => {
  const commands = [];
  const adapter = createAwsSesAdapter({
    client: {
      async send(command) {
        commands.push(command);
        if (command instanceof GetAccountCommand) {
          return {
            ProductionAccessEnabled: true,
            SendingEnabled: true,
          };
        }
        return command.input.NextToken
          ? {
              EmailIdentities: [
                {
                  IdentityName: "news.example.com",
                  IdentityType: "DOMAIN",
                  SendingEnabled: true,
                  VerificationStatus: "SUCCESS",
                },
              ],
            }
          : {
              EmailIdentities: [
                {
                  IdentityName: "mail.example.com",
                  IdentityType: "DOMAIN",
                  SendingEnabled: true,
                  VerificationStatus: "SUCCESS",
                },
              ],
              NextToken: "page-2",
            };
      },
    },
    configuration,
  });

  assert.deepEqual(await adapter.testConnection(), {
    accountMode: "production",
    region: "us-east-1",
    sendingEnabled: true,
    verifiedDomains: ["mail.example.com", "news.example.com"],
  });
  const identityCommands = commands.filter(
    (command) => command instanceof ListEmailIdentitiesCommand,
  );
  assert.equal(identityCommands.length, 2);
  assert.equal(identityCommands[0].input.PageSize, 1_000);
  assert.equal(identityCommands[1].input.NextToken, "page-2");
});

test("SES delivery reserves recipient quota before sending and honors its distributed delay", async () => {
  const commands = [];
  const reservations = [];
  const sleeps = [];
  const adapter = createAwsSesAdapter({
    client: {
      async send(command) {
        commands.push(command);
        return command instanceof GetAccountCommand
          ? {
              ProductionAccessEnabled: true,
              SendQuota: {
                Max24HourSend: 50_000,
                MaxSendRate: 14,
                SentLast24Hours: 120,
              },
              SendingEnabled: true,
            }
          : { MessageId: "010001-quota-safe-send" };
      },
    },
    configuration,
    now: () => new Date("2026-08-24T01:00:00.000Z"),
    quotaGuard: {
      async reserve(input) {
        reservations.push(input);
        return {
          delayMs: 125,
          scheduledAt: new Date("2026-08-24T01:00:00.125Z"),
        };
      },
    },
    async sleep(delayMs) {
      sleeps.push(delayMs);
    },
  });

  await adapter.send(message());
  assert.equal(commands.length, 2);
  assert.ok(commands[0] instanceof GetAccountCommand);
  assert.ok(commands[1] instanceof SendEmailCommand);
  assert.equal(reservations[0].recipientCount, 1);
  assert.equal(reservations[0].snapshot.maxSendRate, 14);
  assert.equal(reservations[0].snapshot.max24HourSend, 50_000);
  assert.deepEqual(sleeps, [125]);
});

test("SES bulk delivery chunks at the safe recipient rate and preserves result order", async () => {
  const commands = [];
  const reservations = [];
  const adapter = createAwsSesAdapter({
    client: {
      async send(command) {
        commands.push(command);
        if (command instanceof GetAccountCommand) {
          return {
            ProductionAccessEnabled: true,
            SendQuota: {
              Max24HourSend: 1_000,
              MaxSendRate: 2.5,
              SentLast24Hours: 0,
            },
            SendingEnabled: true,
          };
        }
        return {
          BulkEmailEntryResults: command.input.BulkEmailEntries.map(
            (entry, index) => ({
              MessageId: `ses-${entry.ReplacementTags[0].Value}-${index}`,
              Status: "SUCCESS",
            }),
          ),
        };
      },
    },
    configuration,
    quotaGuard: {
      async reserve(input) {
        reservations.push(input.recipientCount);
        return { delayMs: 0, scheduledAt: input.now };
      },
    },
  });
  const messages = Array.from({ length: 5 }, (_, index) =>
    message({
      id: `11111111-1111-4111-8111-11111111111${index}`,
      to: [`reader-${index}@example.net`],
    }),
  );

  const results = await adapter.sendBatch(messages);
  assert.deepEqual(reservations, [2, 2, 1]);
  assert.equal(
    commands.filter((command) => command instanceof SendBulkEmailCommand).length,
    3,
  );
  assert.equal(results.length, 5);
  assert.equal(results[0].providerMessageId.includes(messages[0].id), true);
  assert.equal(results[4].providerMessageId.includes(messages[4].id), true);
});

test("SES rolling quota defers without consuming delivery attempts", async () => {
  const commands = [];
  const retryAt = new Date("2026-08-24T01:01:00.000Z");
  const adapter = createAwsSesAdapter({
    client: {
      async send(command) {
        commands.push(command);
        return {
          ProductionAccessEnabled: true,
          SendQuota: {
            Max24HourSend: 200,
            MaxSendRate: 1,
            SentLast24Hours: 200,
          },
          SendingEnabled: true,
        };
      },
    },
    configuration,
    quotaGuard: {
      async reserve() {
        return { retryAt };
      },
    },
  });

  await assert.rejects(
    adapter.send(message({ attemptCount: 5 })),
    (error) =>
      error instanceof OutboundDeliveryError &&
      error.code === "aws_ses_daily_quota_deferred" &&
      error.consumeAttempt === false &&
      error.retryAt?.getTime() === retryAt.getTime(),
  );
  assert.equal(commands.length, 1);
  assert.ok(commands[0] instanceof GetAccountCommand);
});

test("adapters made one after another ask for the quota once a minute", async () => {
  let clock = Date.parse("2026-08-24T01:00:00.000Z");
  const quotaCache = new Map();
  let asked = 0;
  const send = async (region = configuration.region) => {
    const adapter = createAwsSesAdapter({
      client: {
        async send(command) {
          if (command instanceof GetAccountCommand) {
            asked += 1;
            return { SendQuota: { Max24HourSend: 50_000, MaxSendRate: 14, SentLast24Hours: 0 } };
          }
          return { MessageId: "accepted" };
        },
      },
      configuration: { ...configuration, region },
      now: () => new Date(clock),
      quotaCache,
      quotaGuard: { reserve: async ({ now }) => ({ delayMs: 0, scheduledAt: now }) },
    });
    await adapter.send(message());
  };
  await send();
  await send();
  assert.equal(asked, 1);
  await send("eu-west-1");
  assert.equal(asked, 2, "another region has another quota");
  clock += 61_000;
  await send();
  assert.equal(asked, 3);
});

test("SES HTTP and bulk quota throttles defer without consuming attempts", async () => {
  const retryBase = new Date("2026-08-24T01:00:00.000Z");
  for (const { name, status } of [
    { name: "Error", status: 429 },
    { name: "ThrottlingException", status: 400 },
    { name: "TooManyRequestsException", status: 400 },
    { name: "LimitExceededException", status: 400 },
  ]) {
    const httpAdapter = createAwsSesAdapter({
      client: {
        async send() {
          const error = new Error("provider detail must not escape");
          error.name = name;
          error.$metadata = { httpStatusCode: status };
          throw error;
        },
      },
      configuration,
      now: () => retryBase,
    });
    await assert.rejects(
      httpAdapter.send(message()),
      (error) =>
        error instanceof OutboundDeliveryError &&
        error.code === "aws_ses_quota_throttled" &&
        error.consumeAttempt === false &&
        error.retryAt?.getTime() === retryBase.getTime() + 60_000,
      name,
    );
  }

  const bulkAdapter = createAwsSesAdapter({
    client: {
      async send() {
        return {
          BulkEmailEntryResults: [
            { Status: "ACCOUNT_DAILY_QUOTA_EXCEEDED" },
          ],
        };
      },
    },
    configuration,
    now: () => retryBase,
  });
  await assert.rejects(
    bulkAdapter.sendBatch([message()]),
    (error) =>
      error instanceof OutboundDeliveryError &&
      error.code === "aws_ses_quota_throttled" &&
      error.consumeAttempt === false &&
      error.retryAt?.getTime() === retryBase.getTime() + 60_000,
  );
});

test("recorded SNS and EventBridge fixtures map to stable events and safe suppressions", async () => {
  const bounce = mapAwsSesEvent({
    payload: await fixture("aws-ses-sns-bounce"),
    receivedAt,
  });
  const complaint = mapAwsSesEvent({
    payload: await fixture("aws-ses-sns-complaint"),
    receivedAt,
  });
  const delivery = mapAwsSesEvent({
    payload: await fixture("aws-ses-sns-delivery"),
    receivedAt,
  });
  const delay = mapAwsSesEvent({
    payload: await fixture("aws-ses-eventbridge-delay"),
    receivedAt,
  });

  assert.equal(bounce[0].type, "bounced");
  assert.equal(bounce[0].messageId, messageId);
  assert.equal(bounce[0].providerMessageId, "010001-ses-message-fixture");
  assert.deepEqual(bounce[0].suppressions, [
    { email: "reader@example.net", reason: "bounced" },
  ]);
  assert.deepEqual(complaint[0].suppressions, [
    { email: "reader@example.net", reason: "complained" },
  ]);
  assert.equal(delivery[0].type, "delivered");
  assert.equal(delay[0].type, "deferred");
  assert.equal(delay[0].data.delay_type, "MailboxFull");
  assert.equal(JSON.stringify(bounce[0].data).includes("reader@example.net"), false);
  assert.equal(JSON.stringify(bounce[0].data).includes("smtp"), false);
});

test("SES validates envelope before reserving quota and never retries post-accept missing MessageId", async () => {
  let reserved = false;
  const invalidFromAdapter = createAwsSesAdapter({
    client: {
      async send() {
        throw new Error("should not call SES");
      },
    },
    configuration,
    quotaGuard: {
      async reserve() {
        reserved = true;
        return { delayMs: 0, scheduledAt: new Date() };
      },
    },
  });
  await assert.rejects(
    invalidFromAdapter.send(message({ from: "not-an-email" })),
    (error) =>
      error instanceof OutboundDeliveryError &&
      error.code === "invalid_envelope" &&
      error.retryable === false,
  );
  assert.equal(reserved, false);

  const missingIdAdapter = createAwsSesAdapter({
    client: {
      async send() {
        return {};
      },
    },
    configuration,
  });
  await assert.rejects(
    missingIdAdapter.send(message()),
    (error) =>
      error instanceof OutboundDeliveryError &&
      error.code === "aws_ses_invalid_response" &&
      error.retryable === false,
  );
});

test("SES quota reservations use a fresh nonce on retry and defer inline delays above the cap", async () => {
  const reservations = [];
  const sleeps = [];
  const commands = [];
  const scheduledAt = new Date("2026-08-24T01:00:10.000Z");
  let callIndex = 0;

  const adapter = createAwsSesAdapter({
    client: {
      async send(command) {
        commands.push(command);
        return command instanceof GetAccountCommand
          ? {
              ProductionAccessEnabled: true,
              SendQuota: {
                Max24HourSend: 50_000,
                MaxSendRate: 14,
                SentLast24Hours: 0,
              },
              SendingEnabled: true,
            }
          : { MessageId: "010001-nonce-send" };
      },
    },
    configuration,
    now: () => new Date("2026-08-24T01:00:00.000Z"),
    quotaGuard: {
      async reserve(input) {
        reservations.push(input);
        callIndex += 1;
        if (callIndex === 1) {
          return {
            delayMs: AWS_SES_MAX_INLINE_DELAY_MS + 1,
            scheduledAt,
          };
        }
        return {
          delayMs: 0,
          scheduledAt: input.now,
        };
      },
    },
    async sleep(delayMs) {
      sleeps.push(delayMs);
    },
  });

  const payload = message({ attemptCount: 1 });
  await assert.rejects(
    adapter.send(payload),
    (error) =>
      error instanceof OutboundDeliveryError &&
      error.code === "aws_ses_rate_quota_deferred" &&
      error.consumeAttempt === false &&
      error.retryable === true &&
      error.retryAt?.getTime() === scheduledAt.getTime(),
  );
  assert.deepEqual(sleeps, []);
  assert.equal(
    commands.filter((command) => command instanceof SendEmailCommand).length,
    0,
  );

  const result = await adapter.send(payload);
  assert.deepEqual(result, { providerMessageId: "010001-nonce-send" });
  assert.equal(reservations.length, 2);
  assert.match(reservations[0].reservationKey, /^[0-9a-f]{64}$/);
  assert.match(reservations[1].reservationKey, /^[0-9a-f]{64}$/);
  assert.notEqual(
    reservations[0].reservationKey,
    reservations[1].reservationKey,
  );
});

test("SES send validates CC and BCC addresses even without a quota guard and distinguishes rate deferral", async () => {
  let sent = 0;
  const adapter = createAwsSesAdapter({
    client: {
      async send() {
        sent += 1;
        return { MessageId: "unused" };
      },
    },
    configuration,
  });

  for (const override of [{ cc: ["not-an-email"] }, { bcc: ["bad@"] }]) {
    await assert.rejects(
      adapter.send(message(override)),
      (error) =>
        error instanceof OutboundDeliveryError &&
        error.code === "invalid_envelope" &&
        error.retryable === false,
    );
  }
  assert.equal(sent, 0);

  const retryAt = new Date("2026-08-24T01:00:09.000Z");
  const rateDeferredAdapter = createAwsSesAdapter({
    client: {
      async send() {
        return {
          ProductionAccessEnabled: true,
          SendQuota: { Max24HourSend: 50_000, MaxSendRate: 14, SentLast24Hours: 0 },
          SendingEnabled: true,
        };
      },
    },
    configuration,
    now: () => new Date("2026-08-24T01:00:00.000Z"),
    quotaGuard: {
      async reserve() {
        return { reason: "rate", retryAt };
      },
    },
  });
  await assert.rejects(
    rateDeferredAdapter.send(message()),
    (error) =>
      error instanceof OutboundDeliveryError &&
      error.code === "aws_ses_rate_quota_deferred" &&
      error.consumeAttempt === false &&
      error.retryAt?.getTime() === retryAt.getTime(),
  );
});

test("SES gets an accented sender name as an encoded word, singly and in bulk", async () => {
  const senders = [];
  const adapter = createAwsSesAdapter({
    client: {
      async send(command) {
        senders.push(command.input.FromEmailAddress);
        return command instanceof SendBulkEmailCommand
          ? { BulkEmailEntryResults: [{ MessageId: "bulk-1", Status: "SUCCESS" }] }
          : { MessageId: "single-1" };
      },
    },
    configuration,
  });
  const accented = message({ from: "Zoë (News) <news@example.com>" });
  await adapter.send(accented);
  await adapter.sendBatch([accented]);
  const expected = `=?UTF-8?B?${Buffer.from("Zoë (News)").toString("base64")}?= <news@example.com>`;
  assert.deepEqual(senders, [expected, expected]);
});

test("SES sendBatch forwards shared ReplyToAddresses, rejects mismatched replyTo, and marks mid-batch failures non-retryable", async () => {
  const commands = [];
  const adapter = createAwsSesAdapter({
    client: {
      async send(command) {
        commands.push(command);
        return {
          BulkEmailEntryResults: command.input.BulkEmailEntries.map((_, i) => ({
            MessageId: `ses-reply-${i}`,
            Status: "SUCCESS",
          })),
        };
      },
    },
    configuration,
  });

  await adapter.sendBatch([
    message({ replyTo: ["Support <Support@Example.COM>"] }),
    message({
      id: "33333333-3333-4333-8333-333333333333",
      replyTo: ["support@example.com"],
      to: ["second@example.net"],
    }),
  ]);
  assert.deepEqual(commands[0].input.ReplyToAddresses, ["support@example.com"]);

  await assert.rejects(
    adapter.sendBatch([
      message({ replyTo: ["a@example.com"] }),
      message({
        id: "33333333-3333-4333-8333-333333333333",
        replyTo: ["b@example.com"],
        to: ["second@example.net"],
      }),
    ]),
    (error) =>
      error instanceof OutboundDeliveryError &&
      error.code === "aws_ses_incompatible_batch" &&
      error.retryable === false,
  );

  let bulkCalls = 0;
  const partialAdapter = createAwsSesAdapter({
    client: {
      async send(command) {
        if (command instanceof GetAccountCommand) {
          return {
            ProductionAccessEnabled: true,
            SendQuota: { Max24HourSend: 1_000, MaxSendRate: 2.5, SentLast24Hours: 0 },
            SendingEnabled: true,
          };
        }
        bulkCalls += 1;
        if (bulkCalls === 1) {
          return {
            BulkEmailEntryResults: command.input.BulkEmailEntries.map((_, i) => ({
              MessageId: `ses-chunk1-${i}`,
              Status: "SUCCESS",
            })),
          };
        }
        const err = new Error("throttled on chunk 2");
        err.$metadata = { httpStatusCode: 429 };
        throw err;
      },
    },
    configuration,
    quotaGuard: {
      async reserve(input) {
        return { delayMs: 0, scheduledAt: input.now };
      },
    },
  });

  await assert.rejects(
    partialAdapter.sendBatch(
      Array.from({ length: 4 }, (_, index) =>
        message({
          id: `11111111-1111-4111-8111-11111111111${index}`,
          to: [`reader-${index}@example.net`],
        }),
      ),
    ),
    (error) =>
      error instanceof OutboundDeliveryError &&
      error.code === "aws_ses_partial_bulk_failure" &&
      error.retryable === false,
  );
});

test("SES retries transport errors without HTTP status, rejects empty-vs-null bulk mismatch, and never retries truncated bulk responses", async () => {
  const networkAdapter = createAwsSesAdapter({
    client: {
      async send() {
        throw new TypeError("fetch failed: ECONNRESET");
      },
    },
    configuration,
  });
  await assert.rejects(
    networkAdapter.send(message()),
    (error) =>
      error instanceof OutboundDeliveryError &&
      error.code === "aws_ses_connection_error" &&
      error.retryable === true,
  );

  const clientFaultAdapter = createAwsSesAdapter({
    client: {
      async send() {
        const err = new Error("MessageRejected");
        err.name = "MessageRejected";
        err.$fault = "client";
        err.$metadata = { httpStatusCode: 400 };
        throw err;
      },
    },
    configuration,
  });
  await assert.rejects(
    clientFaultAdapter.send(message()),
    (error) =>
      error instanceof OutboundDeliveryError &&
      error.code === "aws_ses_rejected" &&
      error.retryable === false,
  );

  // A refused account keeps the email for a fix; the reason never quotes AWS.
  for (const [name, status] of [
    ["ExpiredTokenException", 403],
    ["AccessDeniedException", 403],
    ["SendingPausedException", 400],
    ["AccountSuspendedException", 400],
  ]) {
    const refused = createAwsSesAdapter({
      client: {
        async send() {
          const err = new Error("private account 123456789012");
          err.name = name;
          err.$fault = "client";
          err.$metadata = { httpStatusCode: status };
          throw err;
        },
      },
      configuration,
    });
    await assert.rejects(
      refused.send(message()),
      (error) =>
        error instanceof OutboundDeliveryError &&
        error.code === "aws_ses_account_rejected" &&
        error.retryable === true &&
        !error.reason.includes("private"),
      name,
    );
  }

  // Empty string html vs null html must be rejected as incompatible before calling SES
  await assert.rejects(
    networkAdapter.sendBatch([
      message({ html: "", id: "11111111-1111-4111-8111-111111111111" }),
      message({ html: null, id: "22222222-2222-4222-8222-222222222222" }),
    ]),
    (error) =>
      error instanceof OutboundDeliveryError &&
      error.code === "aws_ses_incompatible_batch" &&
      error.retryable === false,
  );

  // Truncated bulk response with a transient entry must NOT retry blindly
  const truncatedAdapter = createAwsSesAdapter({
    client: {
      async send() {
        return {
          BulkEmailEntryResults: [{ Status: "ACCOUNT_THROTTLED" }],
        };
      },
    },
    configuration,
  });
  await assert.rejects(
    truncatedAdapter.sendBatch([
      message({ id: "11111111-1111-4111-8111-111111111111", to: ["a@example.net"] }),
      message({ id: "22222222-2222-4222-8222-222222222222", to: ["b@example.net"] }),
    ]),
    (error) =>
      error instanceof OutboundDeliveryError &&
      error.code === "aws_ses_invalid_response" &&
      error.retryable === false,
  );
});

test("SES sendBatch validates sender address before quota, mapAwsSesEvent rejects invalid receivedAt, and testConnection tolerates null responses", async () => {
  let reserved = false;
  let called = false;
  const invalidFromBatchAdapter = createAwsSesAdapter({
    client: {
      async send() {
        called = true;
        return {};
      },
    },
    configuration,
    quotaGuard: {
      async reserve() {
        reserved = true;
        return { delayMs: 0, scheduledAt: new Date() };
      },
    },
  });
  await assert.rejects(
    invalidFromBatchAdapter.sendBatch([message({ from: "not-an-email" })]),
    (error) =>
      error instanceof OutboundDeliveryError &&
      error.code === "invalid_envelope" &&
      error.retryable === false,
  );
  assert.equal(reserved, false);
  assert.equal(called, false);

  const deliveryFixture = await fixture("aws-ses-sns-delivery");
  assert.throws(
    () =>
      mapAwsSesEvent({
        payload: deliveryFixture,
        receivedAt: new Date("not-a-date"),
      }),
    TypeError,
  );

  const sparseAdapter = createAwsSesAdapter({
    client: {
      async send() {
        return null;
      },
    },
    configuration,
  });
  assert.deepEqual(await sparseAdapter.testConnection(), {
    accountMode: "sandbox",
    region: "us-east-1",
    sendingEnabled: false,
    verifiedDomains: [],
  });
});
