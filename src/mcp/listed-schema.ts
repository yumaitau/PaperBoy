import type { StandardSchemaWithJSON } from "@modelcontextprotocol/server";

/** Formats that say all there is to say. A pattern next to one only repeats it. */
const COMPLETE_FORMATS: readonly unknown[] = ["date-time", "uuid"];

function withoutRepeats(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutRepeats);
  if (value === null || typeof value !== "object") return value;
  const { format } = value as { format?: unknown };
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => key !== "pattern" || !COMPLETE_FORMATS.includes(format))
      .map(([key, entry]) => [key, withoutRepeats(entry)]),
  );
}

const shortened = new WeakSet<object>();

/**
 * Lists a tool's schema without the long patterns that the library writes next to
 * the format of every time and ID. They were nearly half of the tool list, which
 * agents load at the start of each session. What a tool accepts stays the same, as
 * it is checked by the schema itself and not by what is listed.
 */
export function listedBriefly<Schema extends StandardSchemaWithJSON | undefined>(schema: Schema): Schema {
  if (!schema || shortened.has(schema)) return schema;
  const standard = schema["~standard"];
  const { input, output } = standard.jsonSchema;
  (schema as { "~standard": unknown })["~standard"] = {
    ...standard,
    jsonSchema: {
      input: (options: Parameters<typeof input>[0]) => withoutRepeats(input(options)),
      output: (options: Parameters<typeof output>[0]) => withoutRepeats(output(options)),
    },
  };
  shortened.add(schema);
  return schema;
}
