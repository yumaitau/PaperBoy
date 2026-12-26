import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { EmailError } from "../src/lib/email-core.ts";
import {
  inboundRecipientDomains,
  inboundSinkholeReasonFromFields,
  inboundSinkholeReasonFromPayload,
  inboundSinkholeReasonFromRaw,
  parseInboundEmailInput,
  parseInboundMime,
} from "../src/lib/inbound-core.ts";
import { receivedEmailWebhookBody } from "../src/lib/webhook-core.ts";

const raw = [
  "From: Jane <jane@example.com>",
  "To: Acme <reply+abc123@mail.desk.test>",
  "Subject: Re: My ticket",
  "Message-ID: <orig@example.com>",
  "MIME-Version: 1.0",
  "Content-Type: text/plain; charset=utf-8",
  "",
  "The printer is still jammed.",
  "",
].join("\r\n");

test("inbound MIME keeps the plus-address used by support desks", async () => {
  const parsed = await parseInboundMime(raw);
  assert.equal(parsed.from, "Jane <jane@example.com>");
  assert.deepEqual(parsed.to, ["Acme <reply+abc123@mail.desk.test>"]);
  assert.equal(parsed.subject, "Re: My ticket");
  assert.equal(parsed.text?.includes("printer"), true);
  assert.equal(parsed.rfc822MessageId, "orig@example.com");
  assert.deepEqual(inboundRecipientDomains(parsed.to), ["mail.desk.test"]);
});

test("inbound JSON accepts the same Resend-shaped receive fields", async () => {
  const parsed = await parseInboundEmailInput({
    from: "jane@example.com",
    html: "<p>Still broken</p>",
    message_id: "<orig@example.com>",
    subject: "Re: My ticket",
    text: "Still broken",
    to: ["reply+abc123@mail.desk.test"],
  });

  assert.equal(parsed.from, "jane@example.com");
  assert.deepEqual(parsed.to, ["reply+abc123@mail.desk.test"]);
  assert.equal(parsed.rfc822MessageId, "orig@example.com");
});

test("malformed inbound MIME fails closed", async () => {
  await assert.rejects(
    () => parseInboundMime("this is not an email"),
    (error) => {
      assert.equal(error instanceof EmailError, true);
      return true;
    },
  );
});

test("email.received webhook includes routing addresses but not the body", () => {
  const body = receivedEmailWebhookBody({
    createdAt: new Date("2026-08-26T00:00:00.000Z"),
    environment: "live",
    from: "jane@example.com",
    messageId: "orig@example.com",
    receivedEmailId: "11111111-1111-4111-8111-111111111111",
    subject: "Re: My ticket",
    to: ["reply+abc123@mail.desk.test"],
  });
  const parsed = JSON.parse(body);
  assert.equal(parsed.type, "email.received");
  assert.deepEqual(parsed.data.to, ["reply+abc123@mail.desk.test"]);
  assert.equal(parsed.data.email_id, "11111111-1111-4111-8111-111111111111");
  assert.equal("text" in parsed.data, false);
  assert.equal("html" in parsed.data, false);
});

test("returned auto-replies and bounce reports fall into the inbound sinkhole", async () => {
  const hardBounce = await readFile(
    new URL("fixtures/feedback/hard-bounce.eml", import.meta.url),
    "utf8",
  );
  const outOfOffice = [
    "From: Jane <jane@example.com>",
    "To: hello@mail.desk.test",
    "Subject: Automatic reply: Re: Your ticket",
    "Auto-Submitted: auto-replied",
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=utf-8",
    "",
    "I am out of the office.",
    "",
  ].join("\r\n");

  assert.equal(inboundSinkholeReasonFromPayload({ email: hardBounce }), "bounce");
  assert.equal(inboundSinkholeReasonFromPayload({ email: outOfOffice }), "auto_reply");
  assert.equal(
    inboundSinkholeReasonFromPayload({
      from: "MAILER-DAEMON@example.net",
      subject: "Undeliverable: Invoice",
      text: "The following message to <dead@example.net> was undeliverable.",
      to: "hello@mail.desk.test",
    }),
    "bounce",
  );
  assert.equal(
    inboundSinkholeReasonFromPayload({
      from: "jane@example.com",
      subject: "Out of Office: next week",
      text: "I am away.",
      to: "hello@mail.desk.test",
    }),
    "auto_reply",
  );
  assert.equal(inboundSinkholeReasonFromPayload({ email: raw }), null);
  assert.equal(
    inboundSinkholeReasonFromPayload({
      from: "jane@example.com",
      subject: "Re: My ticket",
      text: "The printer is still jammed.",
      to: "reply+abc123@mail.desk.test",
    }),
    null,
  );
});

test("email.received webhook strips display names so plus-address matching works", async () => {
  const inbound = await parseInboundMime(raw);
  const body = JSON.parse(
    receivedEmailWebhookBody({
      createdAt: new Date("2026-08-26T00:00:00.000Z"),
      environment: "live",
      from: inbound.from,
      messageId: inbound.rfc822MessageId,
      receivedEmailId: "11111111-1111-4111-8111-111111111111",
      subject: inbound.subject,
      to: inbound.to,
    }),
  );

  assert.equal(body.data.from, "jane@example.com");
  assert.deepEqual(body.data.to, ["reply+abc123@mail.desk.test"]);
});

test("inbound attachment parsing skips empty parts and sanitizes filename and content type", async () => {
  const mime = [
    "From: Jane <jane@example.com>",
    "To: reply@mail.desk.test",
    "Subject: Attachments",
    "MIME-Version: 1.0",
    'Content-Type: multipart/mixed; boundary="b1"',
    "",
    "--b1",
    "Content-Type: text/plain; charset=utf-8",
    "",
    "Body text",
    "--b1",
    'Content-Type: text/plain; charset="utf-8"',
    'Content-Disposition: attachment; filename="empty.txt"',
    "",
    "--b1",
    'Content-Type: APPLICATION/PDF; name="doc.pdf"',
    'Content-Disposition: attachment; filename="doc\u0000\u0007.pdf"',
    "Content-Transfer-Encoding: base64",
    "",
    Buffer.from("pdf-bytes").toString("base64"),
    "--b1--",
    "",
  ].join("\r\n");

  const parsed = await parseInboundMime(mime);
  assert.equal(parsed.attachments.length, 1);
  assert.equal(parsed.attachments[0].filename, "doc.pdf");
  assert.equal(parsed.attachments[0].contentType, "application/pdf");
  assert.equal(parsed.attachments[0].size, 9);
});

test("inbound attachment filenames strip path traversal and preserve valid UTF-16 pairs", async () => {
  const emoji = "😀"; // surrogate pair (2 UTF-16 code units)
  const boundaryName = `${"a".repeat(254)}${emoji}.txt`;
  const mime = [
    "From: Jane <jane@example.com>",
    "To: reply@mail.desk.test",
    "Subject: Traversal",
    "MIME-Version: 1.0",
    'Content-Type: multipart/mixed; boundary="b2"',
    "",
    "--b2",
    "Content-Type: text/plain; charset=utf-8",
    "",
    "Body",
    "--b2",
    "Content-Type: application/pdf",
    'Content-Disposition: attachment; filename="../../etc/passwd"',
    "Content-Transfer-Encoding: base64",
    "",
    Buffer.from("one").toString("base64"),
    "--b2",
    "Content-Type: application/pdf",
    'Content-Disposition: attachment; filename="..\\\\..\\\\secret\\\\report.pdf"',
    "Content-Transfer-Encoding: base64",
    "",
    Buffer.from("two").toString("base64"),
    "--b2",
    "Content-Type: application/pdf",
    'Content-Disposition: attachment; filename=".."',
    "Content-Transfer-Encoding: base64",
    "",
    Buffer.from("three").toString("base64"),
    "--b2",
    "Content-Type: text/plain",
    `Content-Disposition: attachment; filename="${boundaryName}"`,
    "Content-Transfer-Encoding: base64",
    "",
    Buffer.from("four").toString("base64"),
    "--b2--",
    "",
  ].join("\r\n");

  const parsed = await parseInboundMime(mime);
  assert.equal(parsed.attachments.length, 4);
  assert.equal(parsed.attachments[0].filename, "passwd");
  assert.equal(parsed.attachments[1].filename, "report.pdf");
  assert.equal(parsed.attachments[2].filename, "attachment");
  assert.equal(parsed.attachments[3].filename.length, 254);
  assert.equal(parsed.attachments[3].filename.isWellFormed(), true);
});

test("inbound parsing rejects control-char subjects, bounds MIME subjects, and recognises parameterized Auto-Submitted", async () => {
  await assert.rejects(
    () =>
      parseInboundEmailInput({
        from: "jane@example.com",
        subject: "Hi\u0000there",
        text: "Body",
        to: ["reply@mail.desk.test"],
      }),
    EmailError,
  );

  const longSubjectMime = [
    "From: Jane <jane@example.com>",
    "To: reply@mail.desk.test",
    `Subject: ${"x".repeat(997)}😀`,
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=utf-8",
    "",
    "Body",
  ].join("\r\n");
  const parsed = await parseInboundMime(longSubjectMime);
  assert.equal(parsed.subject.length, 997);
  assert.equal(parsed.subject.isWellFormed(), true);

  const parameterizedAutoReply = [
    "From: Jane <jane@example.com>",
    "To: hello@mail.desk.test",
    "Subject: Re: Ticket",
    "Auto-Submitted: auto-replied; owner-email=postmaster@example.com",
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=utf-8",
    "",
    "Away.",
  ].join("\r\n");
  assert.equal(
    inboundSinkholeReasonFromPayload({ email: parameterizedAutoReply }),
    "auto_reply",
  );
});

test("inbound JSON bounds recipient lists, validates cc/bcc together, and keeps truncated bodies well-formed", async () => {
  const { sesEnvelopeRecipient } = await import(
    "../src/lib/inbound-core.ts"
  );

  await assert.rejects(
    () =>
      parseInboundEmailInput({
        from: "jane@example.com",
        subject: "Oversized",
        text: "Body",
        to: Array.from({ length: 101 }, (_, i) => `r${i}@example.com`),
      }),
    (error) =>
      error instanceof EmailError &&
      error.code === "VALIDATION_ERROR" &&
      error.issues.some((issue) => issue.field === "to"),
  );

  await assert.rejects(
    () =>
      parseInboundEmailInput({
        cc: "bad-cc",
        from: "bad-from",
        subject: "Hello",
        text: "Body",
        to: ["ok@example.com"],
      }),
    (error) =>
      error instanceof EmailError &&
      error.code === "VALIDATION_ERROR" &&
      error.issues.some((issue) => issue.field === "from") &&
      error.issues.some((issue) => issue.field === "cc.0"),
  );

  const boundaryText = `a${"😀".repeat(500_000)}`;
  const parsed = await parseInboundEmailInput({
    from: "jane@example.com",
    subject: "Boundary",
    text: boundaryText,
    to: ["reply@example.com"],
  });
  assert.ok(boundaryText.startsWith(parsed.text));
  assert.ok(parsed.text.length > 970_000 && parsed.text.length < boundaryText.length);
  assert.equal(parsed.text.isWellFormed(), true);

  assert.equal(
    sesEnvelopeRecipient(
      "Received: from mx.example.org by inbound-smtp.us-east-1.amazonaws.com for <not..valid@bad>; Mon, 1 Jan 2026 00:00:00 +0000\r\n\r\nHi",
    ),
    null,
  );
});

test("inbound MIME caps excessive recipient lists and rejects non-plain JSON objects", async () => {
  const { MAX_INBOUND_MIME_RECIPIENTS } = await import(
    "../src/lib/inbound-core.ts"
  );
  const recipients = Array.from(
    { length: MAX_INBOUND_MIME_RECIPIENTS + 25 },
    (_, i) => `u${i}@example.com`,
  ).join(", ");
  const hugeToMime = [
    "From: Jane <jane@example.com>",
    `To: ${recipients}`,
    "Subject: Huge recipient list",
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=utf-8",
    "",
    "Body",
  ].join("\r\n");

  const parsed = await parseInboundMime(hugeToMime);
  assert.equal(parsed.to.length, MAX_INBOUND_MIME_RECIPIENTS);

  await assert.rejects(
    () => parseInboundEmailInput(new Date()),
    (error) => error instanceof EmailError && error.code === "VALIDATION_ERROR",
  );

  // Control-character padded JSON message_id is rejected to null instead of silently trimmed.
  const withControlMessageId = await parseInboundEmailInput({
    from: "jane@example.com",
    message_id: "<msg-1@example.com>\r\n",
    subject: "Hello",
    text: "Body",
    to: ["reply@example.com"],
  });
  assert.equal(withControlMessageId.rfc822MessageId, null);

  // Repeated raw headers parse cleanly in linear time without scanning past the header cap.
  const repeatedHeaders = `${Array.from({ length: 1000 }, (_, i) => `X-Note: v${i}`).join("\r\n")}\r\nAuto-Submitted: auto-replied\r\n\r\n${"b".repeat(50_000)}`;
  assert.equal(inboundSinkholeReasonFromPayload(repeatedHeaders), "auto_reply");
});

test("bounces and auto-replies are known by their headers, with the subject as support", () => {
  const reason = (headers) =>
    inboundSinkholeReasonFromRaw(
      `${Object.entries({ From: "Ann <ann@example.net>", ...headers })
        .map(([name, value]) => `${name}: ${value}`)
        .join("\r\n")}\r\n\r\nHi`,
    );
  const report = 'multipart/report; report-type=delivery-status; boundary="x"';
  for (const [headers, expected] of [
    [{ From: "MAILER-DAEMON@mx.example", Subject: "Undelivered Mail Returned to Sender" }, "bounce"],
    [{ "Content-Type": report, Subject: "Undeliverable: Your order" }, "bounce"],
    [{ Subject: "Mail delivery failed", "X-Failed-Recipients": "a@example.net" }, "bounce"],
    [{ "Return-Path": "<>", Subject: "failure notice" }, "bounce"],
    [{ "Return-Path": "<>", Subject: "Undeliverable: Your order" }, "bounce"],
    [{ "Auto-Submitted": "auto-replied", Subject: "Re: Your order" }, "auto_reply"],
    [{ Precedence: "bulk", Subject: "Out of office: back Monday" }, "auto_reply"],
    [{ Subject: "Automatic reply: Your order", "X-Auto-Response-Suppress": "All" }, "auto_reply"],
    [{ Subject: "Undeliverable: Your order" }, null],
    [{ Subject: "Out of office: back Monday" }, null],
    [{ Precedence: "bulk", Subject: "Vacation rental newsletter" }, null],
    [{ "Return-Path": "<ann@example.net>", Subject: "failure notice" }, null],
  ]) {
    assert.equal(reason(headers), expected, JSON.stringify(headers));
  }
});

test("without headers only the exact wording of mail systems counts", () => {
  const reason = (subject) => inboundSinkholeReasonFromFields({ from: "ann@example.net", subject });
  for (const subject of [
    "Undeliverable: Invoice",
    "Undelivered Mail Returned to Sender",
    "Delivery Status Notification (Failure)",
    "Mail delivery failed: returning message to sender",
    "Returned mail: see transcript for details",
    "failure notice",
  ]) {
    assert.equal(reason(subject), "bounce", subject);
  }
  for (const subject of ["Automatic reply: Hi", "Auto-Reply: Hi", "Out of Office: next week", "Vacation reply"]) {
    assert.equal(reason(subject), "auto_reply", subject);
  }
  for (const subject of [
    "My parcel was returned to sender",
    "Re: Delivery failure on order 1043",
    "Vacation rental enquiry",
    "Failure notice from the council",
    "Undeliverable address on my invoice",
  ]) {
    assert.equal(reason(subject), null, subject);
  }
});

test("an address header made to be slow to read is not", async () => {
  // Anyone can send this. nodemailer 9 took 55 seconds over one such header, and
  // four times as long for each doubling, up to the 2 MiB that is accepted.
  const slow = "a-".repeat(100_000);
  const started = performance.now();
  for (const header of ["From", "To", "Cc", "Reply-To"]) {
    const from = header === "From" ? "" : "From: a@example.net\r\n";
    await parseInboundMime(`${from}${header}: ${slow}\r\nSubject: x\r\n\r\nhi`, ["b@example.org"]).catch(
      (error) => assert.equal(error.code, "VALIDATION_ERROR"),
    );
  }
  // A name is cut before it is cleaned, which took 18 seconds the other way round.
  const spaces = " ".repeat(200_000);
  const { from } = await parseInboundMime(
    `From: "Ann ${spaces}<b> Lee${spaces}" <ann@example.net>\r\nTo: b@example.org\r\n\r\nhi`,
  );
  assert.equal(from, "Ann <ann@example.net>");
  assert.ok(performance.now() - started < 3_000, `took ${Math.round(performance.now() - started)} ms`);
});

test("a sender's name is stored on one line without angle brackets or runs of spaces", async () => {
  const nameOf = async (name) =>
    (await parseInboundMime(`From: "${name}" <ann@example.net>\r\nTo: b@example.org\r\n\r\nhi`)).from;
  assert.equal(await nameOf("Ann   <Sales>  Lee"), "Ann Sales Lee <ann@example.net>");
  assert.equal(await nameOf("<<>>"), "ann@example.net");
  assert.equal(await nameOf(`${"x".repeat(199)}👩`), `${"x".repeat(199)} <ann@example.net>`);
});
