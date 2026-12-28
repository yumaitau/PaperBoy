/**
 * The database driver puts the values of a failed query in its error, as text
 * after this and as a property. They are whatever was being read or written:
 * session tokens, addresses, the content of an email. PaperBoy's own messages
 * leave them out, but the libraries under it print such errors whole.
 */
const VALUES = "\nparams: ";
const MAX_DEPTH = 4;

/** Text up to the values. Nothing after them is safe, as one can hold any text. */
function withoutValues(text: string): string {
  const start = text.indexOf(VALUES);
  return start < 0 ? text : `${text.slice(0, start)}${VALUES}<left out>`;
}

/** Where an error happened follows its message, whose end is known. */
function described(error: Error): string {
  const { message, name, stack } = error;
  const start = stack?.indexOf(message) ?? -1;
  if (!stack || !message || start < 0) return withoutValues(stack ?? `${name}: ${message}`);
  return stack.slice(0, start) + withoutValues(message) + stack.slice(start + message.length);
}

function printable(value: unknown, depth = 0): unknown {
  if (typeof value === "string") return withoutValues(value);
  if (value === null || typeof value !== "object") return value;
  if (value instanceof Error) {
    // As text, because printing an error prints its properties as well.
    const own = described(value);
    return value.cause === undefined || depth >= MAX_DEPTH
      ? own
      : `${own}\n  [cause]: ${String(printable(value.cause, depth + 1))}`;
  }
  if (depth >= MAX_DEPTH) return "<too deep to print>";
  if (Array.isArray(value)) return value.map((item) => printable(item, depth + 1));
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return value;
  return Object.fromEntries(
    Object.entries(value).map(([name, item]) => [name, printable(item, depth + 1)]),
  );
}

/** The same error for the runtime to report, which prints what a handler throws. */
export function privateError(error: unknown): unknown {
  if (!(error instanceof Error)) return error;
  const copy = new Error(withoutValues(error.message));
  copy.name = error.name;
  copy.stack = String(printable(error));
  return copy;
}

const installed = Symbol.for("paperboy.private-logs");

/** Have everything that is logged from now on go through the above. */
export function keepLogsPrivate(target: Console = console): void {
  const marked = target as Console & { [installed]?: true };
  if (marked[installed]) return;
  marked[installed] = true;
  for (const level of ["debug", "error", "info", "log", "warn"] as const) {
    const write = target[level].bind(target);
    target[level] = (...values: unknown[]) => write(...values.map((value) => printable(value)));
  }
}
