import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import {
  EmailError,
  emailRequestHash,
  effectiveScheduledAt,
  matchesEmailRequestHash,
  normalizeIdempotencyKey,
  parseSendEmailInput,
} from "../src/lib/email-core.ts";

test("Resend-shaped email input is normalized without building MIME", () => {
  const parsed = parseSendEmailInput({
    from: "PaperBoy <News@münchen.example>",
    html: "<p>Hello</p>",
    subject: "Morning edition",
    tags: [{ name: "edition", value: "morning_1" }],
    text: "Hello",
    to: "Reader <reader@example.com>",
  });

  assert.deepEqual(parsed, {
    attachments: [],
    bcc: [],
    cc: [],
    from: "PaperBoy <News@xn--mnchen-3ya.example>",
    fromAddress: "News@xn--mnchen-3ya.example",
    fromDomain: "xn--mnchen-3ya.example",
    headers: {},
    html: "<p>Hello</p>",
    replyTo: [],
    scheduledAt: null,
    subject: "Morning edition",
    tags: [{ name: "edition", value: "morning_1" }],
    text: "Hello",
    to: ["Reader <reader@example.com>"],
  });
  assert.deepEqual(Object.keys(parsed).sort(), [
    "attachments",
    "bcc",
    "cc",
    "from",
    "fromAddress",
    "fromDomain",
    "headers",
    "html",
    "replyTo",
    "scheduledAt",
    "subject",
    "tags",
    "text",
    "to",
  ]);
  assert.equal("rawMime" in parsed, false);
  assert.equal("date" in parsed, false);
  assert.equal("dkimSignature" in parsed, false);
});

test("missing from and to return field-specific validation issues", () => {
  assert.throws(
    () => parseSendEmailInput({ subject: "Hello", text: "Body" }),
    (error) => {
      assert.equal(error instanceof EmailError, true);
      assert.equal(error.code, "VALIDATION_ERROR");
      assert.deepEqual(
        error.issues.map((issue) => issue.field),
        ["from", "to"],
      );
      return true;
    },
  );
});

test("header injection is rejected while attachments are a supported field", () => {
  assert.throws(
    () =>
      parseSendEmailInput({
        attachments: [],
        from: "sender@example.com\r\nBcc: victim@example.com",
        html: "<p>Hello</p>",
        subject: "Hello\r\nX-Test: injected",
        to: ["reader@example.com"],
      }),
    (error) => {
      assert.equal(error instanceof EmailError, true);
      assert.deepEqual(
        new Set(error.issues.map((issue) => issue.field)),
        new Set(["from", "subject"]),
      );
      return true;
    },
  );
});

test("idempotency keys and canonical request hashes are deterministic", () => {
  const first = parseSendEmailInput({
    from: "sender@example.com",
    subject: "Hello",
    tags: [{ name: "kind", value: "receipt" }],
    text: "Body",
    to: ["one@example.com", "two@example.com"],
  });
  const second = parseSendEmailInput({
    from: "sender@example.com",
    subject: "Hello",
    tags: [{ name: "kind", value: "receipt" }],
    text: "Body",
    to: ["one@example.com", "two@example.com"],
  });

  assert.equal(normalizeIdempotencyKey("order-123"), "order-123");
  assert.equal(normalizeIdempotencyKey(null), null);
  assert.equal(emailRequestHash(first), emailRequestHash(second));
  assert.equal(
    emailRequestHash(first),
    createHash("sha256")
      .update("paperboy:email-request:v2\0")
      .update(
        JSON.stringify({
          from: first.from,
          html: first.html,
          replyTo: first.replyTo,
          cc: first.cc,
          bcc: first.bcc,
          headers: first.headers,
          scheduledAt: first.scheduledAt?.toISOString() ?? null,
          subject: first.subject,
          tags: first.tags,
          text: first.text,
          to: first.to,
        }),
      )
      .digest("hex"),
  );
  assert.match(emailRequestHash(first), /^[0-9a-f]{64}$/);
  assert.throws(() => normalizeIdempotencyKey("contains a space"), EmailError);
});

test("legacy hashes replay only within a verified creation-time grace window", () => {
  const createdAt = new Date("2026-09-06T01:30:00.000Z");
  const cutoff = "2026-09-06T01:30:00.001Z";
  const payload = {
    from: "sender@example.com",
    subject: "Hello",
    text: "Body",
    to: "reader@example.com",
  };
  const parse = (scheduled_at) => parseSendEmailInput({ ...payload, scheduled_at }, {
    now: new Date("2026-09-06T02:00:00.000Z"),
  });
  // Independent pre-v2 SHA-256 fixtures: absent/near/past shared the null digest.
  const legacyNull = {
    createdAt,
    requestHash: "b00341387738539ccc2a7a284d84cf58d3228f7fc1d7db80e9a4cf80d45e37b1",
  };
  const legacyFuture = {
    createdAt,
    requestHash: "9a1704485b3cca4e3fe285303f342508da8c5d6b3c6a441c937adca7c5d885b0",
  };
  for (const instant of [null, "2026-09-06T01:29:00Z", "2026-09-06T01:30:30Z", "2026-09-06T01:31:00Z"]) {
    assert.equal(matchesEmailRequestHash(parse(instant), legacyNull, cutoff), true);
  }
  assert.equal(matchesEmailRequestHash(parse("2026-09-06T01:31:00.001Z"), legacyNull, cutoff), false);
  // Exact old future identities survive becoming due without needing a cutoff.
  assert.equal(matchesEmailRequestHash(parse("2026-09-06T01:32:00Z"), legacyFuture), true);
  assert.equal(matchesEmailRequestHash(parse("2026-09-06T01:32:01Z"), legacyFuture, cutoff), false);
  assert.equal(matchesEmailRequestHash(parse(null), legacyFuture, cutoff), false);
  assert.equal(matchesEmailRequestHash(parse(null), legacyNull), true);
  for (const untrustedCutoff of [undefined, "invalid", "2026-02-30T00:00:00.000Z", "2026-09-06T01:30:00Z", createdAt.toISOString()]) {
    assert.equal(matchesEmailRequestHash(parse("2026-09-06T01:30:30Z"), legacyNull, untrustedCutoff), false);
  }
  assert.equal(matchesEmailRequestHash(parse("2026-09-06T01:30:30Z"), {
    ...legacyNull, createdAt: new Date("2026-09-06T01:30:00.002Z"),
  }, cutoff), false);
  assert.equal(matchesEmailRequestHash({ ...parse(null), subject: "Changed" }, legacyNull, cutoff), false);
  assert.equal(matchesEmailRequestHash(parse(null), { createdAt, requestHash: null }, cutoff), false);
});

test("versioned hashes keep omitted, near, past and future schedules distinct", () => {
  const createdAt = new Date("2026-09-06T01:30:00.000Z");
  const inputs = [null, "2026-09-06T01:29:00Z", "2026-09-06T01:30:30Z", "2026-09-06T01:32:00Z"]
    .map((scheduled_at) => parseSendEmailInput({
      from: "sender@example.com", subject: "Hello", text: "Body",
      to: "reader@example.com", scheduled_at,
    }, { now: createdAt }));
  for (const original of inputs) {
    const stored = { createdAt, requestHash: emailRequestHash(original) };
    for (const retry of inputs) {
      assert.equal(matchesEmailRequestHash(retry, stored, "2026-09-07T00:00:00.000Z"), original === retry);
    }
  }
});

test("scheduled request hashes remain stable across the grace window and due time", () => {
  const payload = {
    from: "sender@example.com",
    scheduled_at: "2026-09-06T01:30:00Z",
    subject: "Hello",
    text: "Body",
    to: "reader@example.com",
  };
  const hashes = [
    "2026-09-06T01:28:59.999Z",
    "2026-09-06T01:29:00Z",
    "2026-09-06T01:30:00Z",
    "2026-09-06T01:31:00Z",
  ].map((instant) =>
    emailRequestHash(parseSendEmailInput(payload, { now: new Date(instant) })),
  );
  assert.equal(new Set(hashes).size, 1);
  const now = new Date("2026-09-06T01:31:00Z");
  for (const scheduled_at of [null, "2026-09-06T01:30:01Z"]) {
    assert.notEqual(
      emailRequestHash(parseSendEmailInput({ ...payload, scheduled_at }, { now })),
      hashes[0],
    );
  }
  assert.equal(
    emailRequestHash(parseSendEmailInput({
      ...payload,
      scheduled_at: "2026-09-06T11:30:00+10:00",
    }, { now })),
    hashes[0],
  );
});

test("reply_to accepts a plus-address used by support desks", () => {
  const parsed = parseSendEmailInput({
    from: "Acme <hello@snagspot.app>",
    reply_to: "reply+abc123@mail.snagspot.test",
    subject: "Re: ticket",
    text: "We are looking into it.",
    to: "jane@example.com",
  });

  assert.deepEqual(parsed.replyTo, ["reply+abc123@mail.snagspot.test"]);
});

test("cc, bcc, and custom headers are accepted with a combined recipient cap", () => {
  const parsed = parseSendEmailInput({
    bcc: "audit@example.com",
    cc: ["Desk <desk@example.com>", "second@example.com"],
    from: "sender@example.com",
    headers: { "X-Campaign": "morning", "List-Unsubscribe": "<https://example.com/unsub>" },
    subject: "Hello",
    text: "Body",
    to: "reader@example.com",
  });

  assert.deepEqual(parsed.cc, ["Desk <desk@example.com>", "second@example.com"]);
  assert.deepEqual(parsed.bcc, ["audit@example.com"]);
  assert.deepEqual(parsed.headers, {
    "X-Campaign": "morning",
    "List-Unsubscribe": "<https://example.com/unsub>",
  });

  assert.throws(
    () =>
      parseSendEmailInput({
        bcc: Array.from({ length: 25 }, (_, index) => `b${index}@example.com`),
        cc: Array.from({ length: 25 }, (_, index) => `c${index}@example.com`),
        from: "sender@example.com",
        subject: "Hello",
        text: "Body",
        to: ["a@example.com"],
      }),
    (error) =>
      error instanceof EmailError &&
      error.issues.some((issue) => issue.field === "to"),
  );
});

test("reserved and malformed headers are rejected", () => {
  for (const headers of [
    { Bcc: "smuggled@example.com" },
    { Subject: "override" },
    { "X-PaperBoy-Internal": "nope" },
    { "Bad Header": "space in name" },
    { "X-Ok": "line one\r\nline two" },
  ]) {
    assert.throws(
      () =>
        parseSendEmailInput({
          from: "sender@example.com",
          headers,
          subject: "Hello",
          text: "Body",
          to: "reader@example.com",
        }),
      EmailError,
    );
  }
});

test("scheduled_at preserves the instant while delivery timing normalises the past", () => {
  const now = new Date("2026-09-05T07:00:00.000Z");
  const future = parseSendEmailInput(
    {
      from: "sender@example.com",
      scheduled_at: "2026-09-06T01:30:00Z",
      subject: "Hello",
      text: "Body",
      to: "reader@example.com",
    },
    { now },
  );
  assert.equal(future.scheduledAt?.toISOString(), "2026-09-06T01:30:00.000Z");

  const past = parseSendEmailInput(
    {
      from: "sender@example.com",
      scheduled_at: "2026-09-04T01:30:00Z",
      subject: "Hello",
      text: "Body",
      to: "reader@example.com",
    },
    { now },
  );
  assert.equal(past.scheduledAt?.toISOString(), "2026-09-04T01:30:00.000Z");
  assert.equal(effectiveScheduledAt(past.scheduledAt, now), null);
  assert.equal(effectiveScheduledAt(future.scheduledAt, now), future.scheduledAt);
  assert.equal(effectiveScheduledAt(new Date(now.getTime() + 60_000), now), null);
  assert.equal(
    effectiveScheduledAt(new Date(now.getTime() + 60_001), now)?.getTime(),
    now.getTime() + 60_001,
  );

  for (const scheduled_at of [
    "tomorrow at noon",
    "2026-09-06 01:30:00",
    "not a date",
    123,
    "2028-09-06T01:30:00Z",
    "2026-02-31T01:30:00Z",
    "2026-04-31T01:30:00Z",
    "2026-09-06T01:30:00+25:00",
  ]) {
    assert.throws(
      () =>
        parseSendEmailInput(
          {
            from: "sender@example.com",
            scheduled_at,
            subject: "Hello",
            text: "Body",
            to: "reader@example.com",
          },
          { now },
        ),
      (error) =>
        error instanceof EmailError &&
        error.issues.some((issue) => issue.field === "scheduled_at"),
    );
  }
});

test("unquoted display-name address-list injection and control bytes are rejected", () => {
  const validQuoted = parseSendEmailInput({
    from: '"Acme, Inc." <sender@example.com>',
    subject: "Quarterly update",
    text: "Hello",
    to: '"Reader; VIP" <reader@example.com>',
  });
  assert.equal(validQuoted.from, '"Acme, Inc." <sender@example.com>');
  assert.deepEqual(validQuoted.to, ['"Reader; VIP" <reader@example.com>']);

  for (const injectedAddress of [
    "spoofed@evil.com, Legit <sender@verified.com>",
    "Team; Spoof <sender@verified.com>",
    "spoofed@evil.com <sender@verified.com>",
    '"Quoted", spoofed@evil.com <sender@verified.com>',
    "Sender\u0000 <sender@verified.com>",
    "sender\u0007@verified.com",
  ]) {
    assert.throws(
      () =>
        parseSendEmailInput({
          from: injectedAddress,
          subject: "Hello",
          text: "Body",
          to: "reader@example.com",
        }),
      (error) =>
        error instanceof EmailError &&
        error.code === "VALIDATION_ERROR" &&
        error.issues.some((issue) => issue.field === "from"),
      `expected from=${JSON.stringify(injectedAddress)} to fail`,
    );

    assert.throws(
      () =>
        parseSendEmailInput({
          from: "sender@example.com",
          subject: "Hello",
          text: "Body",
          to: injectedAddress,
        }),
      (error) =>
        error instanceof EmailError &&
        error.code === "VALIDATION_ERROR" &&
        error.issues.some((issue) => issue.field === "to.0"),
      `expected to=${JSON.stringify(injectedAddress)} to fail`,
    );
  }

  for (const badSubject of ["Hello\u0000World", "Tab\tSubject", "Bell\u0007", "Del\u007f"]) {
    assert.throws(
      () =>
        parseSendEmailInput({
          from: "sender@example.com",
          subject: badSubject,
          text: "Body",
          to: "reader@example.com",
        }),
      (error) =>
        error instanceof EmailError &&
        error.code === "VALIDATION_ERROR" &&
        error.issues.some((issue) => issue.field === "subject"),
      `expected subject=${JSON.stringify(badSubject)} to fail`,
    );
  }

  for (const trailingControl of [
    "reader@example.com\r\n",
    "\treader@example.com",
  ]) {
    assert.throws(
      () =>
        parseSendEmailInput({
          from: "sender@example.com",
          subject: "Hello",
          text: "Body",
          to: trailingControl,
        }),
      (error) =>
        error instanceof EmailError &&
        error.code === "VALIDATION_ERROR" &&
        error.issues.some((issue) => issue.field === "to.0"),
    );
  }

  assert.throws(
    () =>
      parseSendEmailInput({
        from: "sender@example.com",
        scheduled_at: "2026-09-06T01:30:00Z\r\n",
        subject: "Hello",
        text: "Body",
        to: "reader@example.com",
      }),
    (error) =>
      error instanceof EmailError &&
      error.code === "VALIDATION_ERROR" &&
      error.issues.some((issue) => issue.field === "scheduled_at"),
  );
});

test("oversized to arrays cap per-recipient validation issues at 50 entries", () => {
  const oversized = Array.from({ length: 200 }, () => "not-an-email");
  assert.throws(
    () =>
      parseSendEmailInput({
        from: "sender@example.com",
        subject: "Hello",
        text: "Body",
        to: oversized,
      }),
    (error) =>
      error instanceof EmailError &&
      error.code === "VALIDATION_ERROR" &&
      error.issues.some((issue) => issue.field === "to") &&
      error.issues.length <= 51,
  );
});

test("attachment aggregate byte cap is enforced even when filename metadata is invalid", () => {
  const chunk = Buffer.alloc(6 * 1024 * 1024, 0x61).toString("base64");
  assert.throws(
    () =>
      parseSendEmailInput({
        attachments: [
          { content: chunk, content_type: "application/octet-stream", filename: null },
          { content: chunk, content_type: "application/octet-stream", filename: null },
        ],
        from: "sender@example.com",
        subject: "Hello",
        text: "Body",
        to: "reader@example.com",
      }),
    (error) =>
      error instanceof EmailError && error.code === "ATTACHMENTS_TOO_LARGE",
  );

  assert.throws(
    () =>
      parseSendEmailInput({
        attachments: [
          { content: "abc", content_type: "text/plain", filename: "note.txt" },
        ],
        from: "sender@example.com",
        subject: "Hello",
        text: "Body",
        to: "reader@example.com",
      }),
    (error) =>
      error instanceof EmailError &&
      error.code === "VALIDATION_ERROR" &&
      error.issues.some((issue) => issue.field === "attachments.0.content"),
  );
});

test("parseSendEmailInput caps validation issues and rejects invalid clocks", () => {
  const huge = Object.fromEntries(
    Array.from({ length: 250 }, (_, index) => [`extra_${index}`, index]),
  );
  assert.throws(
    () => parseSendEmailInput(huge),
    (error) =>
      error instanceof EmailError &&
      error.code === "VALIDATION_ERROR" &&
      error.issues.length <= 100,
  );

  assert.throws(
    () =>
      parseSendEmailInput(
        {
          from: "sender@example.com",
          scheduled_at: "2026-09-06T01:30:00Z",
          subject: "Hello",
          text: "Body",
          to: "reader@example.com",
        },
        { now: new Date("invalid") },
      ),
    RangeError,
  );
  assert.throws(
    () => effectiveScheduledAt(new Date("2026-09-06T01:30:00Z"), new Date("invalid")),
    RangeError,
  );
});
