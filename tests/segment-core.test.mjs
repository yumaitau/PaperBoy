import assert from "node:assert/strict";
import test from "node:test";
import {
  SegmentError,
  parseContactImportInput,
  parseCreateContactPropertyInput,
  parseCreateSegmentInput,
  parseCreateTopicInput,
  parseTopLevelCreateContactInput,
  parseTopLevelUpdateContactInput,
  parseUpdateContactPropertyInput,
  parseUpdateTopicInput,
} from "../src/lib/segment-core.ts";

test("segment names are required and bounded", () => {
  assert.deepEqual(parseCreateSegmentInput({ name: " Weekly " }), {
    name: "Weekly",
  });
  assert.throws(
    () => parseCreateSegmentInput({ name: " " }),
    (error) => error instanceof SegmentError && error.code === "VALIDATION_ERROR",
  );
  assert.throws(
    () => parseCreateSegmentInput({ name: "x".repeat(121) }),
    (error) => error instanceof SegmentError,
  );
});

test("topics require an immutable default subscription", () => {
  const created = parseCreateTopicInput({
    default_subscription: "opt_out",
    name: "Receipts",
  });

  assert.equal(created.defaultSubscription, "opt_out");
  assert.equal(created.visibility, "private");
  assert.equal(created.description, null);

  assert.throws(
    () => parseCreateTopicInput({ name: "Receipts" }),
    (error) => error instanceof SegmentError,
  );
  assert.throws(
    () =>
      parseCreateTopicInput({
        default_subscription: "opt_in",
        name: "Receipts",
        visibility: "everyone",
      }),
    (error) => error instanceof SegmentError,
  );

  const updated = parseUpdateTopicInput({ visibility: "public" });
  assert.equal(updated.visibility, "public");
  assert.throws(
    () => parseUpdateTopicInput({}),
    (error) => error instanceof SegmentError,
  );
});

test("contact property keys are restricted and typed", () => {
  assert.deepEqual(
    parseCreateContactPropertyInput({ key: "plan_2", type: "string" }),
    { fallbackValue: null, key: "plan_2", type: "string" },
  );
  assert.throws(
    () => parseCreateContactPropertyInput({ key: "plan!", type: "string" }),
    (error) => error instanceof SegmentError,
  );
  assert.throws(
    () =>
      parseCreateContactPropertyInput({
        fallback_value: "free",
        key: "seats",
        type: "number",
      }),
    (error) => error instanceof SegmentError,
  );
  assert.throws(
    () =>
      parseCreateContactPropertyInput({
        fallback_value: Number.NaN,
        key: "seats",
        type: "number",
      }),
    (error) => error instanceof SegmentError,
  );
  assert.throws(
    () =>
      parseUpdateContactPropertyInput(
        { fallback_value: "not-a-number" },
        "number",
      ),
    (error) => error instanceof SegmentError,
  );
  assert.throws(
    () =>
      parseUpdateContactPropertyInput(
        { fallback_value: Number.POSITIVE_INFINITY },
        "number",
      ),
    (error) => error instanceof SegmentError,
  );
  assert.deepEqual(
    parseUpdateContactPropertyInput({ fallback_value: 42 }, "number"),
    { fallbackValue: "42" },
  );
  assert.throws(
    () =>
      parseCreateContactPropertyInput({
        fallback_value: "x".repeat(1001),
        key: "plan",
        type: "string",
      }),
    (error) => error instanceof SegmentError && error.code === "VALIDATION_ERROR",
  );
  assert.throws(
    () =>
      parseCreateContactPropertyInput({
        fallback_value: "free\nline",
        key: "plan",
        type: "string",
      }),
    (error) => error instanceof SegmentError && error.code === "VALIDATION_ERROR",
  );
  assert.throws(
    () =>
      parseUpdateContactPropertyInput(
        { fallback_value: "x".repeat(1001) },
        "string",
      ),
    (error) => error instanceof SegmentError && error.code === "VALIDATION_ERROR",
  );
  assert.throws(
    () =>
      parseUpdateContactPropertyInput(
        { fallback_value: "bad\u0000value" },
        "string",
      ),
    (error) => error instanceof SegmentError && error.code === "VALIDATION_ERROR",
  );
  assert.throws(
    () =>
      parseTopLevelCreateContactInput({
        email: "reader@example.net",
        properties: { bio: "x".repeat(4001) },
      }),
    (error) => error instanceof SegmentError && error.code === "VALIDATION_ERROR",
  );
  assert.throws(
    () =>
      parseTopLevelCreateContactInput({
        email: "reader@example.net",
        properties: { bio: "hello\u0000world" },
      }),
    (error) => error instanceof SegmentError && error.code === "VALIDATION_ERROR",
  );
});

test("top-level contacts accept Resend-shaped fields", () => {
  const created = parseTopLevelCreateContactInput({
    email: "Reader@Example.net ",
    first_name: "Ada",
    properties: { plan: "pro", seats: 3 },
    segments: [{ id: "33333333-3333-4333-8333-333333333333" }],
    topics: [
      {
        id: "44444444-4444-4434-8344-444444444444",
        subscription: "opt_in",
      },
    ],
    unsubscribed: false,
  });

  assert.equal(created.email, "reader@example.net");
  assert.equal(created.firstName, "Ada");
  assert.deepEqual(created.properties, { plan: "pro", seats: 3 });

  const updated = parseTopLevelUpdateContactInput({ unsubscribed: true });
  assert.equal(updated.unsubscribed, true);
  assert.throws(
    () => parseTopLevelUpdateContactInput({}),
    (error) => error instanceof SegmentError,
  );
  assert.throws(
    () => parseTopLevelCreateContactInput({ email: "not-an-email" }),
    (error) => error instanceof SegmentError,
  );
});

test("contact imports accept JSON and string-encoded references", () => {
  const parsed = parseContactImportInput({
    column_map: { email: "Email" },
    csv: "Email\nreader@example.net\n",
    on_conflict: "upsert",
    segments: '[{"id":"33333333-3333-4333-8333-333333333333"}]',
  });

  assert.equal(parsed.onConflict, "upsert");
  assert.equal(parsed.segments.length, 1);
  assert.throws(
    () => parseContactImportInput({ csv: "Email\nreader@example.net\n", on_conflict: "merge" }),
    (error) => error instanceof SegmentError,
  );
  assert.throws(
    () => parseContactImportInput({}),
    (error) => error instanceof SegmentError,
  );
  assert.throws(
    () =>
      parseContactImportInput({
        csv: `email\n${"a".repeat(1024 * 1024 + 1)}`,
      }),
    (error) => error instanceof SegmentError && error.code === "CSV_TOO_LARGE",
  );
  assert.throws(
    () =>
      parseTopLevelCreateContactInput({
        email: "reader@example.net",
        properties: { score: Number.NaN },
      }),
    (error) => error instanceof SegmentError && error.code === "VALIDATION_ERROR",
  );
  assert.throws(
    () =>
      parseTopLevelCreateContactInput({
        email: "reader@example.net",
        properties: { score: Number.POSITIVE_INFINITY },
      }),
    (error) => error instanceof SegmentError && error.code === "VALIDATION_ERROR",
  );
  for (const reserved of ["__proto__", "constructor", "prototype"]) {
    assert.throws(
      () => parseCreateContactPropertyInput({ key: reserved, type: "string" }),
      (error) => error instanceof SegmentError && error.code === "VALIDATION_ERROR",
    );
    const props = JSON.parse(`{"${reserved}":"x"}`);
    assert.throws(
      () =>
        parseTopLevelCreateContactInput({
          email: "reader@example.net",
          properties: props,
        }),
      (error) => error instanceof SegmentError && error.code === "VALIDATION_ERROR",
    );
    assert.throws(
      () => parseTopLevelUpdateContactInput({ properties: props }),
      (error) => error instanceof SegmentError && error.code === "VALIDATION_ERROR",
    );
  }

  // Segment and topic reference objects reject unknown keys and cap array size.
  assert.throws(
    () =>
      parseTopLevelCreateContactInput({
        email: "reader@example.net",
        segments: [{ extra: true, id: "33333333-3333-4333-8333-333333333333" }],
      }),
    (error) => error instanceof SegmentError && error.code === "VALIDATION_ERROR",
  );
  assert.throws(
    () =>
      parseTopLevelCreateContactInput({
        email: "reader@example.net",
        topics: [
          {
            extra: 1,
            id: "44444444-4444-4434-8344-444444444444",
            subscription: "opt_in",
          },
        ],
      }),
    (error) => error instanceof SegmentError && error.code === "VALIDATION_ERROR",
  );
  assert.throws(
    () =>
      parseTopLevelCreateContactInput({
        email: "reader@example.net",
        segments: Array.from({ length: 201 }, () => ({
          id: "33333333-3333-4333-8333-333333333333",
        })),
      }),
    (error) => error instanceof SegmentError && error.code === "VALIDATION_ERROR",
  );
  assert.throws(
    () =>
      parseContactImportInput({
        csv: "email\nreader@example.net\n",
        topics: Array.from({ length: 201 }, () => ({
          id: "44444444-4444-4434-8344-444444444444",
          subscription: "opt_in",
        })),
      }),
    (error) => error instanceof SegmentError && error.code === "VALIDATION_ERROR",
  );

  // Control characters before trimming, non-string file_name, and clean single-field update errors.
  assert.throws(
    () =>
      parseTopLevelCreateContactInput({
        email: "reader@example.net\t",
      }),
    (error) => error instanceof SegmentError && error.code === "VALIDATION_ERROR",
  );
  assert.throws(
    () =>
      parseTopLevelCreateContactInput({
        email: "reader@example.net",
        first_name: "Ada\r\n",
      }),
    (error) => error instanceof SegmentError && error.code === "VALIDATION_ERROR",
  );
  assert.throws(
    () => parseTopLevelUpdateContactInput({ email: "bad" }),
    (error) =>
      error instanceof SegmentError &&
      error.code === "VALIDATION_ERROR" &&
      error.issues.length === 1 &&
      error.issues[0].field === "email",
  );
  assert.throws(
    () => parseUpdateTopicInput({ visibility: "secret" }),
    (error) =>
      error instanceof SegmentError &&
      error.code === "VALIDATION_ERROR" &&
      error.issues.length === 1 &&
      error.issues[0].field === "visibility",
  );
  assert.throws(
    () =>
      parseContactImportInput({
        column_map: { email: "Email\r\n" },
        csv: "Email\nreader@example.net\n",
      }),
    (error) => error instanceof SegmentError && error.code === "VALIDATION_ERROR",
  );
  assert.throws(
    () =>
      parseContactImportInput({
        csv: "email\nreader@example.net\n",
        file_name: 123,
      }),
    (error) =>
      error instanceof SegmentError &&
      error.code === "VALIDATION_ERROR" &&
      error.issues.some((issue) => issue.field === "file_name"),
  );
  assert.throws(
    () =>
      parseContactImportInput({
        column_map: `{"email":"${"a".repeat(20_000)}"}`,
        csv: "email\nreader@example.net\n",
      }),
    (error) =>
      error instanceof SegmentError &&
      error.code === "VALIDATION_ERROR" &&
      error.issues.some((issue) => issue.field === "column_map"),
  );
  assert.throws(
    () =>
      parseContactImportInput({
        csv: "email\nreader@example.net\n",
        segments: `[${" ".repeat(70_000)}]`,
      }),
    (error) =>
      error instanceof SegmentError &&
      error.code === "VALIDATION_ERROR" &&
      error.issues.some((issue) => issue.field === "segments"),
  );
  assert.throws(
    () =>
      parseContactImportInput({
        csv: "email\nreader@example.net\n",
        topics: `[${" ".repeat(70_000)}]`,
      }),
    (error) =>
      error instanceof SegmentError &&
      error.code === "VALIDATION_ERROR" &&
      error.issues.some((issue) => issue.field === "topics"),
  );
  assert.throws(
    () =>
      parseContactImportInput({
        csv: "email\nreader@example.net\n",
        file_name: `${"a".repeat(1025)}.csv`,
      }),
    (error) =>
      error instanceof SegmentError &&
      error.code === "VALIDATION_ERROR" &&
      error.issues.some((issue) => issue.field === "file_name"),
  );
});
