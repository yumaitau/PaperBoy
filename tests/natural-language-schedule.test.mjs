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
    assert.match(parsed.error ?? "", /add UTC\+1[01]:00 or UTC\+1[01]:00 to it/, text);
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

test("the offsets suggested when the clocks change are ones that can be typed", () => {
  const text = "1 November 2026 at 1:30 am";
  const newYork = (value) =>
    parseNaturalLanguageSchedule(value, new Date("2026-10-20T00:00:00Z"), "America/New_York");
  const suggested = newYork(text).error.match(/UTC[+-]\d\d:\d\d/g);
  assert.deepEqual(suggested, ["UTC-04:00", "UTC-05:00"]);
  assert.deepEqual(
    suggested.map((offset) => newYork(`${text} ${offset}`).date?.toISOString()),
    ["2026-11-01T05:30:00.000Z", "2026-11-01T06:30:00.000Z"],
  );
});

test("a day and a time are not mixed up, in whatever order they are written", () => {
  const reference = new Date("2026-06-10T00:00:00Z");
  const forms = [
    (day, clock) => `${day} March ${clock}`,
    (day, clock) => `March ${day} ${clock}`,
    (day, clock) => `Mar. ${day}, ${clock}`,
    (day, clock) => `March ${day}, 2027 at ${clock}`,
    (day, clock) => `${clock} March ${day}`,
    (day, clock) => `${clock} on ${day} Mar`,
    (day, clock) => `${day}/3 ${clock}`,
    (day, clock) => `${day}/3/2027 ${clock}`,
  ];
  const clocks = { "0:07": [0, 7], "9.30": [9, 30], "9:30pm": [21, 30], "11 am": [11, 0], "20:15": [20, 15], "23.30": [23, 30] };
  for (const written of forms) {
    for (const [clock, [hour, minute]] of Object.entries(clocks)) {
      for (let day = 1; day <= 31; day += 1) {
        const text = written(day, clock);
        const { date, error } = parseNaturalLanguageSchedule(text, reference, "UTC");
        assert.equal(date?.getTime(), Date.UTC(2027, 2, day, hour, minute), `${text}: ${error ?? date?.toISOString()}`);
      }
    }
  }
  for (const text of ["1 March 9:00 - 10:00", "9:00 1 March 10:00", "1 March 9:00 to 3 March 10:00", "10 January 24 9:00"]) {
    assert.equal(parseNaturalLanguageSchedule(text, reference, "UTC").date, null, text);
  }
});

test("words that would change the date are never skipped", () => {
  // Monday noon in Sydney.
  const reference = new Date("2026-12-28T01:00:00Z");
  const read = (text) => parseNaturalLanguageSchedule(text, reference, "Australia/Sydney");
  for (const text of ["the day after tomorrow at 9am", "day after tomorrow 9am", "9am day after tomorrow"]) {
    assert.equal(read(text).date?.toISOString(), "2026-12-29T22:00:00.000Z", text);
  }
  for (const [text, word] of [
    ["a week from friday at 9am", "a week from"],
    ["every friday at 9am", "every"],
    ["not friday 9am", "not"],
    ["9am tomorrow (Perth time)", "Perth"],
  ]) {
    const { date, error } = read(text);
    assert.equal(date, null, text);
    assert.ok(error.startsWith(`"${word}" was not understood.`), error);
    // What it suggests instead can be typed.
    assert.ok(read(/such as "(.*)"\.$/.exec(error)[1]).date > reference);
  }
  for (const text of ["please send it on Friday, at 9am sharp.", "at 9am on Friday", "(Friday) 9am local time"]) {
    assert.equal(read(text).date?.toISOString(), "2026-12-31T22:00:00.000Z", text);
  }
});
