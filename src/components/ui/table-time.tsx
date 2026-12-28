import { formatDateTime } from "@/lib/time";

/** A date over its time, so that a narrow column does not break it into four lines. */
export function TableTime({ timeZone, value }: { timeZone: string; value: Date }) {
  const [date, ...time] = formatDateTime(value, timeZone).split(", ");
  return (
    <time className="table-time" dateTime={value.toISOString()}>
      {date}
      <span>{time.join(", ")}</span>
    </time>
  );
}
