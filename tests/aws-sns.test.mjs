import assert from "node:assert/strict";
import test from "node:test";
import vectors from "./fixtures/providers/aws-sns-signatures.json" with { type: "json" };
import {
  AwsSnsVerificationError,
  awsSnsStringToSign,
  confirmAwsSnsSubscription,
  parseAwsSnsEnvelope,
  verifyAwsSnsEnvelope,
} from "../src/lib/aws-sns.ts";

const payload = {
  Type: "Notification",
  MessageId: "11111111-1111-4111-8111-111111111111",
  TopicArn: "arn:aws:sns:us-east-1:123456789012:paperboy-ses-events",
  Subject: "SES event",
  Message: "{\"eventType\":\"Delivery\"}",
  Timestamp: "2026-08-24T01:02:03.000Z",
  SignatureVersion: "2",
  Signature: "ZmFrZS1zaWduYXR1cmU=",
  SigningCertURL:
    "https://sns.us-east-1.amazonaws.com/SimpleNotificationService-0123456789abcdef.pem",
};
test("SNS canonical signing input uses the documented fields and a final newline", () => {
  const envelope = parseAwsSnsEnvelope(payload);
  assert.equal(
    awsSnsStringToSign(envelope),
    [
      "Message",
      payload.Message,
      "MessageId",
      payload.MessageId,
      "Subject",
      payload.Subject,
      "Timestamp",
      payload.Timestamp,
      "TopicArn",
      payload.TopicArn,
      "Type",
      payload.Type,
    ].join("\n") + "\n",
  );
  assert.equal(awsSnsStringToSign(envelope).endsWith("\n"), true);
});

test("SNS verification rejects an unexpected topic before fetching a certificate", async () => {
  let fetched = false;
  await assert.rejects(
    () =>
      verifyAwsSnsEnvelope({
        expectedTopicArn:
          "arn:aws:sns:us-east-1:123456789012:different-topic",
        fetcher: async () => {
          fetched = true;
          throw new Error("must not fetch");
        },
        payload,
      }),
    (error) =>
      error instanceof AwsSnsVerificationError &&
      error.code === "TOPIC_MISMATCH",
  );
  assert.equal(fetched, false);
});

for (const envelope of vectors.envelopes) {
  test(`SNS verifies independent ${envelope.Type} v${envelope.SignatureVersion} signature`, async () => {
    const verify = (payload) => verifyAwsSnsEnvelope({
      expectedTopicArn: envelope.TopicArn,
      fetcher: async () => new Response(vectors.certificate),
      payload,
    });
    assert.equal((await verify(envelope)).MessageId, envelope.MessageId);
    await assert.rejects(
      () => verify({ ...envelope, Message: "tampered" }),
      (error) => error instanceof AwsSnsVerificationError && error.code === "INVALID_SIGNATURE",
    );
  });
}

test("SNS verification bounds the AWS certificate response before parsing", async () => {
  await assert.rejects(
    () =>
      verifyAwsSnsEnvelope({
        expectedTopicArn: payload.TopicArn,
        fetcher: async () =>
          new Response("oversized", {
            headers: { "Content-Length": String(64 * 1024 + 1) },
          }),
        payload,
      }),
    (error) =>
      error instanceof AwsSnsVerificationError &&
      error.code === "CERTIFICATE_UNAVAILABLE",
  );
});

test("SNS verification maps non-RSA certificate crypto errors to INVALID_SIGNATURE", async () => {
  // Self-signed Ed25519 test certificate (private key discarded).
  const ed25519Cert =
    "-----BEGIN CERTIFICATE-----\n" +
    "MIIBETCBxKADAgECAhQ166zLbF90RCdw+84jsGnJVTNtZzAFBgMrZXAwDzENMAsG\n" +
    "A1UEAwwEdGVzdDAeFw0yNjEyMjUwNzU4NDhaFw0zNjEyMjIwNzU4NDhaMA8xDTAL\n" +
    "BgNVBAMMBHRlc3QwKjAFBgMrZXADIQAaEPfH1a9nRyII3glNzKMId246EZJ+d/aJ\n" +
    "pUh+40EkkKMyMDAwHQYDVR0OBBYEFLpfJi1v4Cnd8sd3PdT+Lw/kjCdsMA8GA1Ud\n" +
    "EwEB/wQFMAMBAf8wBQYDK2VwA0EAGmS99LMQddClTTObBE9/4a8WV92vT5Yir88h\n" +
    "zQzNefeHE9GYR74xktHrXCoy2uLNt+Hb4Q6dulKn+PgtMAXZCA==\n" +
    "-----END CERTIFICATE-----\n";
  await assert.rejects(
    () =>
      verifyAwsSnsEnvelope({
        expectedTopicArn: payload.TopicArn,
        fetcher: async () => new Response(ed25519Cert),
        payload,
      }),
    (error) =>
      error instanceof AwsSnsVerificationError &&
      error.code === "INVALID_SIGNATURE",
  );
});

test("SNS parser rejects newline smuggling in single-line envelope fields and non-plain objects", () => {
  assert.throws(
    () => parseAwsSnsEnvelope(new Date()),
    (error) =>
      error instanceof AwsSnsVerificationError &&
      error.code === "INVALID_MESSAGE",
  );
  for (const field of ["MessageId", "Subject", "Timestamp"]) {
    assert.throws(
      () =>
        parseAwsSnsEnvelope({
          ...payload,
          [field]: `${payload[field]}\nMessageId\nforged`,
        }),
      (error) =>
        error instanceof AwsSnsVerificationError &&
        error.code === "INVALID_MESSAGE",
    );
  }
  assert.throws(
    () =>
      parseAwsSnsEnvelope({
        ...payload,
        Type: "SubscriptionConfirmation",
        SubscribeURL:
          "https://sns.us-east-1.amazonaws.com/?Action=ConfirmSubscription",
        Token: "tok\nTopicArn\nforged",
      }),
    (error) =>
      error instanceof AwsSnsVerificationError &&
      error.code === "INVALID_MESSAGE",
  );
  // Multiline JSON Message remains valid.
  const multiline = parseAwsSnsEnvelope({
    ...payload,
    Message: '{\n  "eventType": "Delivery"\n}',
  });
  assert.equal(multiline.Message, '{\n  "eventType": "Delivery"\n}');

  // Control characters such as tabs in SigningCertURL and malformed base64 lengths are rejected.
  assert.throws(
    () =>
      parseAwsSnsEnvelope({
        ...payload,
        SigningCertURL:
          "https://sns.us-east-1\t.amazonaws.com/SimpleNotificationService-0123456789abcdef.pem",
      }),
    (error) =>
      error instanceof AwsSnsVerificationError &&
      error.code === "INVALID_MESSAGE",
  );
  assert.throws(
    () =>
      parseAwsSnsEnvelope({
        ...payload,
        Signature: "abc",
      }),
    (error) =>
      error instanceof AwsSnsVerificationError &&
      error.code === "INVALID_MESSAGE",
  );
  // Loose non-ISO timestamps are rejected.
  for (const timestamp of ["2026", "Jan 1 2026", "2026-08-24 01:02:03Z"]) {
    assert.throws(
      () => parseAwsSnsEnvelope({ ...payload, Timestamp: timestamp }),
      (error) =>
        error instanceof AwsSnsVerificationError &&
        error.code === "INVALID_MESSAGE",
    );
  }
});

test("SNS verification rejects certificates whose validFrom date is in the future", async () => {
  // Self-signed Ed25519 certificate valid 2035-01-01 .. 2036-01-01 (private key discarded).
  const futureCert =
    "-----BEGIN CERTIFICATE-----\n" +
    "MIIBHzCB0qADAgECAhR5AN30BXPtGEI2y5e7hTIWqVF7LDAFBgMrZXAwFjEUMBIG\n" +
    "A1UEAwwLZnV0dXJlLXRlc3QwHhcNMzUwMTAxMDAwMDAwWhcNMzYwMTAxMDAwMDAw\n" +
    "WjAWMRQwEgYDVQQDDAtmdXR1cmUtdGVzdDAqMAUGAytlcAMhAFpL42Et+P0wd3B/\n" +
    "Nd8RJug/4NuKJW0cymA6KrhT8WxUozIwMDAdBgNVHQ4EFgQUAlzNoVboe5a4LPu6\n" +
    "YLNn4AUzLakwDwYDVR0TAQH/BAUwAwEB/zAFBgMrZXADQQCQVmKCUUDk41J6HRi3\n" +
    "2owU68vJDZ/atVPEcn5iigRHERww8EofSoW/UhTcSyTfyg2uJcCLQfzc5VLKDzRl\n" +
    "+BAB\n" +
    "-----END CERTIFICATE-----\n";
  await assert.rejects(
    () =>
      verifyAwsSnsEnvelope({
        expectedTopicArn: payload.TopicArn,
        fetcher: async () => new Response(futureCert),
        payload,
      }),
    (error) =>
      error instanceof AwsSnsVerificationError &&
      error.code === "CERTIFICATE_UNAVAILABLE",
  );

  // Bodyless Response objects (only `.text()`) still verify valid certs and enforce size limits.
  const firstEnvelope = vectors.envelopes[0];
  const verifiedBodyless = await verifyAwsSnsEnvelope({
    expectedTopicArn: firstEnvelope.TopicArn,
    fetcher: async () => ({
      body: null,
      headers: new Headers(),
      ok: true,
      status: 200,
      text: async () => vectors.certificate,
    }),
    payload: firstEnvelope,
  });
  assert.equal(verifiedBodyless.MessageId, firstEnvelope.MessageId);

  await assert.rejects(
    () =>
      verifyAwsSnsEnvelope({
        expectedTopicArn: firstEnvelope.TopicArn,
        fetcher: async () => ({
          body: null,
          headers: new Headers(),
          ok: true,
          status: 200,
          text: async () => "x".repeat(64 * 1024 + 1),
        }),
        payload: firstEnvelope,
      }),
    (error) =>
      error instanceof AwsSnsVerificationError &&
      error.code === "CERTIFICATE_UNAVAILABLE",
  );

  // ConfirmSubscription rejects non-root paths and duplicate query parameters.
  const baseConfirm = {
    Message: "You have chosen to subscribe",
    MessageId: "confirm-id-1",
    Signature: "AAAA",
    SignatureVersion: "1",
    SigningCertURL: payload.SigningCertURL,
    Timestamp: "2026-08-24T01:02:03.000Z",
    Token: "tok-123",
    TopicArn: payload.TopicArn,
    Type: "SubscriptionConfirmation",
  };
  for (const badSubscribeURL of [
    `https://sns.us-east-1.amazonaws.com/extra?Action=ConfirmSubscription&TopicArn=${encodeURIComponent(payload.TopicArn)}&Token=tok-123`,
    `https://sns.us-east-1.amazonaws.com/?Action=ConfirmSubscription&Action=DeleteTopic&TopicArn=${encodeURIComponent(payload.TopicArn)}&Token=tok-123`,
  ]) {
    await assert.rejects(
      () =>
        confirmAwsSnsSubscription({
          envelope: { ...baseConfirm, SubscribeURL: badSubscribeURL },
          fetcher: async () => assert.fail("must not confirm malformed SubscribeURL"),
        }),
      (error) =>
        error instanceof AwsSnsVerificationError &&
        error.code === "INVALID_MESSAGE",
    );
  }
});
