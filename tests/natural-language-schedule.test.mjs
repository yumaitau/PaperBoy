import assert from "node:assert/strict";
import test from "node:test";
import {
  formatNaturalLanguageSchedule,
  parseNaturalLanguageSchedule,
  scheduleReference,
} from "../src/lib/natural-language-schedule.ts";

const reference = new Date("2026-08-25T02:00:00.000Z");
const timeZone = "Australia/Sydney";

test("natural schedule parses future local dates in Australia/Sydney", () => {
  const parsed = parseNaturalLanguageSchedule(
    "Thursday 3rd September 10 am",
    reference,
    timeZone,
  );

  assert.equal(parsed.error, null);
  assert.equal(parsed.date?.toISOString(), "2026-09-03T00:00:00.000Z");
  assert.match(parsed.label ?? "", /Thursday 3 September 2026 at 10:00 am AEST/);
});

test("natural schedule exposes conflicting weekday and calendar date", () => {
  const parsed = parseNaturalLanguageSchedule(
    "Wednesday 3rd September 10 am",
    reference,
    timeZone,
  );

  assert.equal(parsed.date, null);
  assert.match(parsed.error ?? "", /3 September 2026 is Thursday, not Wednesday/);
});

test("natural schedule requires one future day and time", () => {
  assert.match(
    parseNaturalLanguageSchedule("September", reference, timeZone).error ?? "",
    /day and time/,
  );
  assert.match(
    parseNaturalLanguageSchedule("yesterday at 10 am", reference, timeZone).error ?? "",
    /future/,
  );
});

test("natural schedule formatter includes fixed timezone abbreviation", () => {
  assert.match(
    formatNaturalLanguageSchedule("2026-12-03T23:00:00.000Z", timeZone),
    /Friday 4 December 2026 at 10:00 am AEDT/,
  );
});

test("relative schedules use the user's calendar across midnight boundaries", () => {
  for (const [instant, zone, expected] of [
    ["2026-08-25T16:00:30.123Z", "Australia/Sydney", "2026-08-27T00:00:00.000Z"],
    ["2026-08-25T02:00:30.123Z", "America/New_York", "2026-08-25T14:00:00.000Z"],
    ["2026-08-25T20:00:30.123Z", "Asia/Kolkata", "2026-08-27T04:30:00.000Z"],
  ]) {
    const parsed = parseNaturalLanguageSchedule("tomorrow at 10 am", new Date(instant), zone);
    assert.equal(parsed.error, null, zone);
    assert.equal(parsed.date?.toISOString(), expected, zone);
  }
});

test("relative calendar schedules apply the target date's daylight-saving offset", () => {
  const parsed = parseNaturalLanguageSchedule(
    "tomorrow at 10 am",
    new Date("2026-10-03T12:00:00.000Z"),
    timeZone,
  );
  assert.equal(parsed.error, null);
  assert.equal(parsed.date?.toISOString(), "2026-10-03T23:00:00.000Z");
});

test("natural schedule honors explicit timezone offsets", () => {
  for (const [text, expected] of [
    ["Thursday 3 September 2026 10 am UTC", "2026-09-03T10:00:00.000Z"],
    ["Thursday 3 September 2026 10 am +0530", "2026-09-03T04:30:00.000Z"],
    ["Thursday 3 September 2026 11 pm UTC", "2026-09-03T23:00:00.000Z"],
  ]) {
    const parsed = parseNaturalLanguageSchedule(text, reference, timeZone);
    assert.equal(parsed.error, null, text);
    assert.equal(parsed.date?.toISOString(), expected, text);
  }
});

test("an explicit offset is not rejected by a gap in the display timezone", () => {
  const parsed = parseNaturalLanguageSchedule(
    "Sunday 4 October 2026 2:30 am UTC",
    reference,
    timeZone,
  );
  assert.equal(parsed.error, null);
  assert.equal(parsed.date?.toISOString(), "2026-10-04T02:30:00.000Z");
});

test("natural schedule rejects ranges instead of silently choosing their start", () => {
  for (const text of [
    "3 September 2026 from 10 am to 11 am",
    "3 September 2026 10 am - 4 September 2026 10 am",
  ]) {
    const parsed = parseNaturalLanguageSchedule(text, reference, timeZone);
    assert.equal(parsed.date, null, text);
    assert.match(parsed.error ?? "", /one unambiguous future date and time/, text);
  }
});

test("natural schedule rejects nonexistent calendar dates even with explicit offsets", () => {
  const parsed = parseNaturalLanguageSchedule(
    "30 February 2027 10 am UTC",
    reference,
    timeZone,
  );
  assert.equal(parsed.date, null);
  assert.ok(parsed.error);

  const invalidRef = parseNaturalLanguageSchedule(
    "tomorrow at 10 am",
    new Date("invalid"),
    timeZone,
  );
  assert.equal(invalidRef.date, null);
  assert.ok(invalidRef.error);

  for (const bad of [
    "\ntomorrow at 10 am",
    "tomorrow\u0000 at 10 am",
    `${" ".repeat(500)}tomorrow at 10 am`,
    "1 January 10000 at 10 am",
  ]) {
    const rejected = parseNaturalLanguageSchedule(bad, reference, timeZone);
    assert.equal(rejected.date, null);
    assert.ok(rejected.error);
  }
});

test("dates and weekdays roll forward by the user's clock, not the machine's", () => {
  // 1 pm on Saturday 26 December in Sydney. Tests run in UTC, like the Worker.
  const now = new Date("2026-12-26T02:00:00.000Z");
  for (const [text, expected] of [
    ["26 December at 11 pm", "2026-12-26T12:00:00.000Z"],
    ["26 December at 9 am", "2027-12-25T22:00:00.000Z"],
    ["3 January at 9 am", "2027-01-02T22:00:00.000Z"],
    ["Saturday at 3 pm", "2026-12-26T04:00:00.000Z"],
    ["Saturday at 9 am", "2027-01-01T22:00:00.000Z"],
    ["Monday at 10 am", "2026-12-27T23:00:00.000Z"],
    ["next Friday 5pm", "2027-01-01T06:00:00.000Z"],
    ["26 December at 11 pm -0500", "2026-12-27T04:00:00.000Z"],
    ["in 90 minutes", "2026-12-26T03:30:00.000Z"],
  ]) {
    const parsed = parseNaturalLanguageSchedule(text, now, timeZone);
    assert.equal(parsed.error, null, text);
    assert.equal(parsed.date?.toISOString(), expected, text);
  }
  for (const text of ["last Friday at 5 pm", "26 December 2026 at 9 am", "yesterday at 9 am"]) {
    assert.match(parseNaturalLanguageSchedule(text, now, timeZone).error ?? "", /future/, text);
  }
});

test("a time that the clocks skip or repeat is explained and can be given an offset", () => {
  for (const text of ["4 October 2026 at 2:30 am", "4 April 2027 at 2:30 am"]) {
    const parsed = parseNaturalLanguageSchedule(text, reference, timeZone);
    assert.match(parsed.error ?? "", /clocks change/, text);
  }
  const parsed = parseNaturalLanguageSchedule("4 April 2027 at 2:30 am +10:00", reference, timeZone);
  assert.equal(parsed.date?.toISOString(), "2027-04-03T16:30:00.000Z");
});

test("the schedule counts from the moment its preview was shown", () => {
  const now = new Date("2026-12-26T13:05:00.000Z");
  assert.equal(
    scheduleReference("2026-12-26T12:50:00.000Z", now).toISOString(),
    "2026-12-26T12:50:00.000Z",
  );
  for (const bad of [null, undefined, "", "soon", "2026-12-26T14:00:00.000Z"]) {
    assert.equal(scheduleReference(bad, now), now);
  }
});
