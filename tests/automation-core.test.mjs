import assert from "node:assert/strict";
import test from "node:test";
import {
  AutomationError,
  parseCreateAutomationInput,
  parseUpdateAutomationInput,
} from "../src/lib/automation-core.ts";
import {
  CustomEventError,
  parseCreateEventInput,
  parseSendEventInput,
  parseUpdateEventInput,
  validateEventPayload,
} from "../src/lib/custom-event-core.ts";

test("event definitions reject reserved prefixes", () => {
  assert.deepEqual(parseCreateEventInput({ name: " signup " }), {
    name: "signup",
    schema: null,
  });
  assert.deepEqual(
    parseCreateEventInput({ name: "signup", schema: { plan: "string" } }),
    { name: "signup", schema: { plan: "string" } },
  );
  assert.throws(
    () => parseCreateEventInput({ name: "resend:signup" }),
    (error) => error instanceof CustomEventError,
  );
  assert.throws(
    () => parseCreateEventInput({ name: "signup", schema: { plan: "uuid" } }),
    (error) => error instanceof CustomEventError,
  );
  for (const key of ["__proto__", "constructor", "prototype"]) {
    assert.throws(
      () =>
        parseCreateEventInput({
          name: "signup",
          schema: JSON.parse(`{"${key}":"string"}`),
        }),
      (error) => error instanceof CustomEventError,
    );
  }

  const updated = parseUpdateEventInput({ name: "trial" });
  assert.equal(updated.name, "trial");
  assert.throws(
    () => parseUpdateEventInput({}),
    (error) => error instanceof CustomEventError,
  );
  assert.throws(
    () => parseUpdateEventInput({ name: "" }),
    (error) =>
      error instanceof CustomEventError &&
      error.issues.length === 1 &&
      error.issues[0].field === "name",
  );
});

test("sending requires exactly one contact reference", () => {
  const sent = parseSendEventInput({
    email: "Reader@Example.net",
    event: "signup",
    payload: { plan: "pro" },
  });

  assert.equal(sent.email, "reader@example.net");
  assert.deepEqual(sent.payload, { plan: "pro" });
  assert.throws(
    () =>
      parseSendEventInput({
        contact_id: "33333333-3333-4333-8333-333333333333",
        email: "reader@example.net",
        event: "signup",
      }),
    (error) => error instanceof CustomEventError,
  );
  assert.throws(
    () => parseSendEventInput({ event: "signup" }),
    (error) => error instanceof CustomEventError,
  );
  assert.throws(
    () =>
      parseSendEventInput({
        email: "reader@a..b.com",
        event: "signup",
      }),
    (error) => error instanceof CustomEventError,
  );
  assert.throws(
    () =>
      parseSendEventInput({
        email: "\nreader@example.net",
        event: "signup",
      }),
    (error) => error instanceof CustomEventError,
  );
  assert.throws(
    () =>
      parseSendEventInput({
        email: "reader@example.net",
        event: "signup",
        payload: { blob: "x".repeat(265_000) },
      }),
    (error) => error instanceof CustomEventError,
  );
});

test("payloads validate against definition schemas", () => {
  assert.deepEqual(
    validateEventPayload({ plan: "string", seats: "number" }, { plan: "pro" }),
    [],
  );
  assert.deepEqual(
    validateEventPayload({ seats: "number" }, { seats: "many" }),
    [{ field: "payload.seats", message: "Must be a number." }],
  );
  assert.deepEqual(validateEventPayload(null, { anything: 1 }), []);
  // Schema keys matching Object.prototype members do not read inherited functions when omitted.
  assert.deepEqual(
    validateEventPayload(
      { constructor: "string", toString: "string", plan: "string" },
      { plan: "pro" },
    ),
    [],
  );
});

test("automations require a trigger step with an event", () => {
  const created = parseCreateAutomationInput({
    name: "Welcome",
    steps: [{ event: "signup", type: "trigger" }],
  });

  assert.equal(created.triggerEvent, "signup");
  assert.equal(created.status, "disabled");

  assert.throws(
    () => parseCreateAutomationInput({ name: "Welcome", steps: [] }),
    (error) => error instanceof AutomationError,
  );
  assert.throws(
    () =>
      parseCreateAutomationInput({
        name: "Welcome",
        steps: [{ type: "delay" }],
      }),
    (error) => error instanceof AutomationError,
  );

  const updated = parseUpdateAutomationInput({ status: "enabled" });
  assert.equal(updated.status, "enabled");
  assert.throws(
    () => parseUpdateAutomationInput({}),
    (error) => error instanceof AutomationError,
  );
  // Oversized step or connection graphs fail validation instead of bloating D1 rows.
  assert.throws(
    () =>
      parseCreateAutomationInput({
        name: "Oversized",
        steps: [{ blob: "x".repeat(270_000), event: "signup", type: "trigger" }],
      }),
    (error) => error instanceof AutomationError,
  );
  assert.throws(
    () =>
      parseUpdateAutomationInput({
        connections: [{ note: "y".repeat(270_000) }],
      }),
    (error) =>
      error instanceof AutomationError &&
      error.issues.length === 1 &&
      error.issues[0].field === "connections",
  );

  // Circular and excessively deep graphs/payloads are rejected before JSON serialization.
  const circular = { event: "signup", type: "trigger" };
  circular.self = circular;
  assert.throws(
    () =>
      parseCreateAutomationInput({
        name: "Circular",
        steps: [circular],
      }),
    (error) => error instanceof AutomationError,
  );
  let deeplyNested = { leaf: "ok" };
  for (let i = 0; i < 70; i += 1) {
    deeplyNested = { next: deeplyNested };
  }
  assert.throws(
    () =>
      parseSendEventInput({
        email: "reader@example.net",
        event: "signup",
        payload: deeplyNested,
      }),
    (error) => error instanceof CustomEventError,
  );
});

test("refused steps say what is missing", () => {
  const refusal = (steps) => {
    try {
      parseCreateAutomationInput({ name: "Welcome", steps });
    } catch (error) {
      return error.issues.map(({ field, message }) => `${field}: ${message}`).join();
    }
    return null;
  };
  assert.match(refusal([]), /^steps: Provide a list of 1-150 steps/);
  // The shape that somebody would guess, with the event where it is not looked for.
  assert.match(
    refusal([{ config: { event_name: "order.paid" }, type: "trigger" }]),
    /^steps: Include a trigger step .*"event": "order\.paid"/,
  );
  assert.match(refusal([{ blob: "x".repeat(270_000), event: "signup", type: "trigger" }]), /256 KiB/);
  assert.equal(refusal([{ event: "signup", type: "trigger" }]), null);
});
