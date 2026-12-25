import assert from "node:assert/strict";
import test from "node:test";
import {
  AutomationError,
  parseCreateAutomationInput,
  parseUpdateAutomationInput,
} from "../src/lib/automation-core.ts";
import {
  BroadcastError,
  parseCreateBroadcastInput,
  parseUpdateBroadcastInput,
} from "../src/lib/broadcast-core.ts";
import {
  CustomEventError,
  parseSendEventInput,
  parseUpdateEventInput,
  validateEventPayload,
} from "../src/lib/custom-event-core.ts";

const audienceId = "11111111-1111-4111-8111-111111111111";
const templateId = "22222222-2222-4222-8222-222222222222";

test("broadcast scheduled_for rejects impossible rollover calendar dates and control-char subjects", () => {
  for (const invalidTimestamp of [
    "2026-02-31T10:00:00Z",
    "2026-04-31T10:00:00Z",
    "2026-05-01T10:00:00+25:00",
    "2026-05-01T24:00:00Z",
  ]) {
    assert.throws(
      () =>
        parseCreateBroadcastInput({
          audience_id: audienceId,
          from: "news@example.com",
          name: "Edition",
          scheduled_for: invalidTimestamp,
          template_id: templateId,
        }),
      (error) =>
        error instanceof BroadcastError &&
        error.code === "VALIDATION_ERROR" &&
        error.issues.some((issue) => issue.field === "scheduled_for"),
      invalidTimestamp,
    );

    assert.throws(
      () => parseUpdateBroadcastInput({ scheduled_for: invalidTimestamp }),
      (error) =>
        error instanceof BroadcastError &&
        error.code === "VALIDATION_ERROR" &&
        error.issues.some((issue) => issue.field === "scheduled_for"),
      invalidTimestamp,
    );
  }

  const valid = parseCreateBroadcastInput({
    audience_id: audienceId,
    from: "news@example.com",
    name: "Edition",
    scheduled_for: "2026-02-28T10:00:00+10:00",
    template_id: templateId,
  });
  assert.equal(valid.scheduledFor?.toISOString(), "2026-02-28T00:00:00.000Z");

  assert.throws(
    () => parseUpdateBroadcastInput({ subject: "Bad\u0000Subject" }),
    (error) =>
      error instanceof BroadcastError &&
      error.issues.some((issue) => issue.field === "subject"),
  );

  for (const invalidSubject of [
    "Hello {{{name}}}",
    "Hello {{__proto__}}",
    "Hello {{unclosed",
  ]) {
    assert.throws(
      () => parseUpdateBroadcastInput({ subject: invalidSubject }),
      (error) =>
        error instanceof BroadcastError &&
        error.issues.some((issue) => issue.field === "subject"),
      invalidSubject,
    );
  }

  assert.throws(
    () =>
      parseUpdateBroadcastInput({
        html: "<p>{{contact.name}}</p>",
        subject: "Hi {{contact}}",
      }),
    (error) =>
      error instanceof BroadcastError &&
      error.issues.some((issue) => issue.field === "html"),
  );

  assert.equal(
    parseUpdateBroadcastInput({ subject: "Hi {{contact.name}}" }).subject,
    "Hi {{contact.name}}",
  );
});

test("custom event validation rejects unsupported update fields, control chars, and non-finite numbers", () => {
  assert.throws(
    () => parseUpdateEventInput({ name: "signup", extra: true }),
    (error) =>
      error instanceof CustomEventError &&
      error.issues.some((issue) => issue.field === "extra"),
  );

  assert.throws(
    () =>
      parseSendEventInput({
        email: "reader@example.net",
        event: "bad\nevent",
      }),
    (error) =>
      error instanceof CustomEventError &&
      error.issues.some((issue) => issue.field === "event"),
  );

  assert.throws(
    () =>
      parseSendEventInput({
        email: "reader\u0000@example.net",
        event: "signup",
      }),
    (error) =>
      error instanceof CustomEventError &&
      error.issues.some((issue) => issue.field === "email"),
  );

  const issues = validateEventPayload(
    { amount: "number" },
    { amount: Number.NaN },
  );
  assert.equal(issues.length, 1);
  assert.equal(issues[0].field, "payload.amount");

  const infIssues = validateEventPayload(
    { amount: "number" },
    { amount: Number.POSITIVE_INFINITY },
  );
  assert.equal(infIssues.length, 1);
  assert.deepEqual(
    validateEventPayload({ amount: "number" }, { amount: 42 }),
    [],
  );

  for (const validDate of [
    "2026-10-05",
    "2028-02-29",
    "2026-10-05T08:30:00Z",
    "2026-10-05T08:30:00.123+11:00",
  ]) {
    assert.deepEqual(
      validateEventPayload({ happened_at: "date" }, { happened_at: validDate }),
      [],
      validDate,
    );
  }

  for (const invalidDate of [
    "1",
    "hello 1",
    "2026-02-29",
    "2026-02-31",
    "2026-05-01T25:00:00Z",
    "2026-05-01T10:00:00+25:00",
    "2026-05-01 10:00:00",
    123456,
  ]) {
    assert.deepEqual(
      validateEventPayload(
        { happened_at: "date" },
        { happened_at: invalidDate },
      ),
      [{ field: "payload.happened_at", message: "Must be a date." }],
      String(invalidDate),
    );
  }
});

test("automation validation rejects unsupported update fields, huge connection lists, and control-char triggers", () => {
  assert.throws(
    () => parseUpdateAutomationInput({ name: "Welcome", bogus: 1 }),
    (error) =>
      error instanceof AutomationError &&
      error.issues.some((issue) => issue.field === "bogus"),
  );

  assert.throws(
    () =>
      parseCreateAutomationInput({
        connections: Array.from({ length: 501 }, () => ({})),
        name: "Welcome",
        steps: [{ event: "signup", type: "trigger" }],
      }),
    (error) =>
      error instanceof AutomationError &&
      error.issues.some((issue) => issue.field === "connections"),
  );

  assert.throws(
    () =>
      parseCreateAutomationInput({
        name: "Welcome",
        steps: [{ event: "signup\r\n", type: "trigger" }],
      }),
    (error) =>
      error instanceof AutomationError &&
      error.issues.some((issue) => issue.field === "steps"),
  );
});
