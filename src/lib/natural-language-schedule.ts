import * as chrono from "chrono-node";
import { formatLocalDateTime, normalizeTimeZone, parseLocalDateTime } from "@/lib/time";

export type NaturalLanguageScheduleResult =
  | { date: Date; error: null; label: string }
  | { date: null; error: string; label: null };

const WEEKDAY_PATTERN =
  /\b(sunday|monday|tuesday|wednesday|thursday|friday|saturday)\b/i;

const MAX_FORMATTER_CACHE_SIZE = 500;
const scheduleLabelFormatters = new Map<string, Intl.DateTimeFormat>();
const scheduleInputFormatters = new Map<string, Intl.DateTimeFormat>();

function setBoundedFormatter(
  cache: Map<string, Intl.DateTimeFormat>,
  key: string,
  value: Intl.DateTimeFormat,
): void {
  if (cache.size >= MAX_FORMATTER_CACHE_SIZE) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, value);
}

const utcWeekdayFormatter = new Intl.DateTimeFormat("en-AU", {
  timeZone: "UTC",
  weekday: "long",
});
const utcCalendarFormatter = new Intl.DateTimeFormat("en-AU", {
  day: "numeric",
  month: "long",
  timeZone: "UTC",
  year: "numeric",
});

export function formatNaturalLanguageSchedule(
  value: Date | string,
  timeZone: string,
): string {
  const zone = normalizeTimeZone(timeZone);
  let formatter = scheduleLabelFormatters.get(zone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-AU", {
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
      month: "long",
      timeZone: zone,
      timeZoneName: "short",
      weekday: "long",
      year: "numeric",
    });
    setBoundedFormatter(scheduleLabelFormatters, zone, formatter);
  }
  return formatter.format(new Date(value));
}

export function naturalLanguageScheduleInput(
  value: Date | string,
  timeZone: string,
): string {
  const zone = normalizeTimeZone(timeZone);
  let formatter = scheduleInputFormatters.get(zone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-AU", {
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
      month: "long",
      timeZone: zone,
      weekday: "long",
      year: "numeric",
    });
    setBoundedFormatter(scheduleInputFormatters, zone, formatter);
  }
  return formatter.format(new Date(value));
}

/**
 * The instant that relative text such as "tomorrow" or "in 2 hours" counts from.
 * The form sends back the one its preview used, so that a page left open past
 * midnight saves the date it showed.
 */
export function scheduleReference(value: unknown, now = new Date()): Date {
  const shown = typeof value === "string" ? new Date(value) : now;
  return shown <= now ? shown : now;
}

const MONTH = "(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\\.?";
const DAY = "\\d{1,2}(?:st|nd|rd|th)?";
const CLOCK = "\\d{1,2}[:.]\\d{2}(?![\\d.])";
const CLOCK_THEN_DATE = new RegExp(`(${CLOCK}(?:\\s?[ap]\\.?m\\b\\.?)?)\\s+(?=(?:${DAY}\\s+(?:of\\s+)?)?${MONTH}(?:\\s|$))`, "gi");
const MONTH_THEN_DAY = new RegExp(`(${DAY}\\s+(?:of\\s+)?)?\\b(${MONTH})\\s+(${DAY})(?![\\d:.]|\\s?[ap]\\.?m\\b|[a-z])(?:\\s*,)?`, "gi");
const NUMERIC_DATE = "\\d{1,2}/\\d{1,2}(?:/\\d{2,4})?|\\d{1,2}\\.\\d{1,2}\\.\\d{2,4}";
const DATE_THEN_CLOCK = new RegExp(`(${DAY}(?:\\s+of)?\\s+${MONTH}|${NUMERIC_DATE})\\s*,?\\s+(${CLOCK})`, "gi");

/**
 * The same day and time in the one order that Chrono always reads right. It takes
 * the 21 of "1 March 21:30" and the 24 of "January 24 1pm" for a year, and reads
 * "23:30 March 19" as 30 March at 19:00.
 */
function clearlyWritten(text: string): string {
  return text
    // Without the article it is read as tomorrow.
    .replace(/(?:\bthe\s+)?\bday after tomorrow\b/gi, "the day after tomorrow")
    .replace(CLOCK_THEN_DATE, (_, clock: string) => `${clock.replace(/^(\d+)\./, "$1:")} on `)
    .replace(MONTH_THEN_DAY, (all, dayAlready, month, day) => (dayAlready ? all : `${day} ${month}`))
    .replace(DATE_THEN_CLOCK, (_, date: string, clock: string) => `${date} at ${clock.replace(".", ":")}`);
}

/** Words and marks around a date and time that change nothing about it. */
const FILLER = /\b(?:at|on|the|by|please|send|sent|schedule|scheduled|it|this|for|sharp|exactly|later|local|time|and|of|in)\b|[\s,.;:!?()"'@–—-]+/gi;

/** How far ahead of UTC the wall clock in `timeZone` is at `instant`. */
function minutesAhead(instant: number, timeZone: string): number {
  const minute = Math.floor(instant / 60_000);
  return Date.parse(`${formatLocalDateTime(new Date(minute * 60_000), timeZone)}:00Z`) / 60_000 - minute;
}

/** The offsets before and after the clocks change on the day `typed`. */
function offsetsAround(typed: Date, timeZone: string): string {
  const day = 24 * 60 * 60_000;
  return [-day, day]
    .map((distance) => {
      const ahead = minutesAhead(typed.getTime() + distance, timeZone);
      const two = (value: number) => String(value).padStart(2, "0");
      return `UTC${ahead < 0 ? "-" : "+"}${two(Math.floor(Math.abs(ahead) / 60))}:${two(Math.abs(ahead) % 60)}`;
    })
    .join(" or ");
}

/**
 * Parse natural-language text containing one future day and time.
 * Relative dates use the reference instant in the normalized user timezone;
 * explicit offsets determine the instant, while labels use the user timezone.
 * Returns a date and label on success, or null values with a validation message
 * for missing, ambiguous, invalid, nonexistent local, or non-future input.
 */
export function parseNaturalLanguageSchedule(
  value: unknown,
  reference: Date,
  timeZone: string,
): NaturalLanguageScheduleResult {
  if (
    typeof value !== "string" ||
    value.length > 500 ||
    /[\u0000-\u001f\u007f]/.test(value) ||
    !Number.isFinite(reference.getTime())
  ) {
    return {
      date: null,
      error: "Type one future date and time.",
      label: null,
    };
  }
  const text = value.trim();
  if (!text || text.length > 200) {
    return {
      date: null,
      error: "Type one future date and time.",
      label: null,
    };
  }

  const zone = normalizeTimeZone(timeZone);
  // Chrono accepts numeric offsets and abbreviations, not IANA zone names.
  // Anchor relative dates to the user's calendar at the reference instant.
  const referenceOffset = minutesAhead(reference.getTime(), zone);
  // No `forwardDate`: Chrono decides what is past with the machine's own zone,
  // so a browser and a UTC server disagreed by a week or a whole year.
  const written = clearlyWritten(text);
  const results = chrono.en.GB.parse(written, {
    instant: reference,
    timezone: referenceOffset,
  });
  if (results.length !== 1 || results[0].end) {
    return {
      date: null,
      error: "Type one unambiguous future date and time.",
      label: null,
    };
  }

  // Chrono skips what it does not know, and reads "a week from Friday" as Friday.
  const { index, text: understood } = results[0];
  const rest = `${written.slice(0, index)} ${written.slice(index + understood.length)}`;
  const unknown = rest.replace(FILLER, " ").trim().replace(/\s+/g, " ");
  if (unknown) {
    return {
      date: null,
      error: `"${unknown}" was not understood. Type one date and time, such as "${naturalLanguageScheduleInput(new Date(reference.getTime() + 7 * 24 * 60 * 60_000), zone)}".`,
      label: null,
    };
  }

  const { start } = results[0];
  const weekdayOnly = start.isCertain("weekday") && !start.isCertain("day");
  if (!(start.isCertain("day") || weekdayOnly) || !start.isCertain("hour")) {
    return {
      date: null,
      error: "Include both a day and time.",
      label: null,
    };
  }

  const [year, month, day, hour] = (["year", "month", "day", "hour"] as const).map(
    (part) => start.get(part),
  );
  const minute = start.get("minute") ?? 0;
  if (year === null || month === null || day === null || hour === null) {
    return {
      date: null,
      error: "Type one unambiguous future date and time.",
      label: null,
    };
  }
  const offset = start.isCertain("timezoneOffset") ? start.get("timezoneOffset") : null;
  // The wall-clock time as typed, held in UTC fields so that no zone applies yet.
  let typed = new Date(Date.UTC(year, month - 1, day, hour, minute));
  if (
    year < 1970 ||
    year > 9998 ||
    typed.getUTCFullYear() !== year ||
    typed.getUTCMonth() !== month - 1 ||
    typed.getUTCDate() !== day ||
    typed.getUTCHours() !== hour ||
    typed.getUTCMinutes() !== minute
  ) {
    return {
      date: null,
      error: "Type a real calendar date and time.",
      label: null,
    };
  }

  // "Friday" and "3 September" mean the next one.
  const nowThere =
    offset === null
      ? Date.parse(`${formatLocalDateTime(reference, zone)}:00Z`)
      : reference.getTime() + offset * 60_000;
  if (typed.getTime() <= nowThere && !/\b(?:last|past|previous)\b/i.test(text)) {
    if (weekdayOnly) {
      typed = new Date(typed.getTime() + 7 * 24 * 60 * 60_000);
    } else if (!start.isCertain("year")) {
      typed = new Date(Date.UTC(year + 1, month - 1, day, hour, minute));
    }
  }

  const date =
    offset === null
      ? parseLocalDateTime(typed.toISOString().slice(0, 16), zone)
      : new Date(typed.getTime() + (start.get("second") ?? 0) * 1_000 - offset * 60_000);
  if (!date) {
    return {
      date: null,
      error: `The clocks change then, so that local time is skipped or happens twice. Choose another time, or add ${offsetsAround(typed, zone)} to it.`,
      label: null,
    };
  }
  if (date <= reference) {
    return {
      date: null,
      error: "Choose a future date and time.",
      label: null,
    };
  }

  const requestedWeekday = WEEKDAY_PATTERN.exec(text)?.[1];
  if (requestedWeekday) {
    // Validate the weekday in the calendar the user typed, before converting
    // an explicit offset to their display timezone (which can change the day).
    const actualWeekday = utcWeekdayFormatter.format(typed);
    if (requestedWeekday.toLowerCase() !== actualWeekday.toLowerCase()) {
      const calendarLabel = utcCalendarFormatter.format(typed);
      return {
        date: null,
        error: `${calendarLabel} is ${actualWeekday}, not ${requestedWeekday}.`,
        label: null,
      };
    }
  }

  return {
    date,
    error: null,
    label: formatNaturalLanguageSchedule(date, zone),
  };
}
