/**
 * Request bodies generated from the OpenAPI schemas: mostly valid, with values
 * that tend to break parsers, text handling, and SQL mixed in. The same seed
 * gives the same choices.
 */

export type FuzzSchema = {
  $ref?: string;
  additionalProperties?: FuzzSchema | boolean;
  allOf?: FuzzSchema[];
  anyOf?: FuzzSchema[];
  const?: unknown;
  enum?: unknown[];
  format?: string;
  items?: FuzzSchema;
  maximum?: number;
  minimum?: number;
  oneOf?: FuzzSchema[];
  properties?: Record<string, FuzzSchema>;
  required?: string[];
  type?: string | string[];
};

const HOSTILE: unknown[] = [
  "",
  " ",
  "\0",
  "a\0b",
  "a\nb",
  "\ud800",
  "İ",
  "👩‍👩‍👧".repeat(50),
  "x".repeat(5_000),
  "{{",
  "{{name}}",
  "%",
  "';--",
  "__proto__",
  "../..",
  "1e999",
  "2026-02-30",
  "a@b",
  '"Doe, J" <a@b.com>',
  "a@b.com,c@d.com",
  -1,
  0,
  1.5,
  1e21,
  true,
  null,
  [],
  {},
  [[]],
  [null],
  { constructor: 1 },
  Array.from({ length: 150 }, (_, index) => index),
];

export function createFuzzer(input: {
  definitions: Record<string, FuzzSchema>;
  /** A believable value for a named text field, or undefined to use a default. */
  text: (name: string, pick: <T>(values: readonly T[]) => T) => unknown;
  seed: number;
}) {
  let state = input.seed;
  function random(): number {
    state = (state * 48_271) % 2_147_483_647;
    return state / 2_147_483_647;
  }
  const chance = (probability: number) => random() < probability;
  const pick = <T>(values: readonly T[]): T => values[Math.floor(random() * values.length)];

  function resolve(schema: FuzzSchema): FuzzSchema {
    return schema.$ref ? resolve(input.definitions[schema.$ref.split("/").at(-1)!]) : schema;
  }

  function object(schema: FuzzSchema, depth: number): Record<string, unknown> {
    const result: Record<string, unknown> = {};
    for (const [name, property] of Object.entries(schema.properties ?? {})) {
      if (chance(schema.required?.includes(name) ? 0.97 : 0.6)) {
        result[name] = value(property, name, depth + 1);
      }
    }
    if (!schema.properties && typeof schema.additionalProperties === "object") {
      result.plan = value(schema.additionalProperties, "", depth + 1);
    }
    if (chance(0.03)) result.unexpected = pick(HOSTILE);
    return result;
  }

  function value(unresolved: FuzzSchema, name = "", depth = 0): unknown {
    const schema = resolve(unresolved);
    if (depth > 5 || chance(0.04)) return pick(HOSTILE);
    if (schema.const !== undefined) return schema.const;
    if (schema.enum) return pick(schema.enum);
    const variants = schema.oneOf ?? schema.anyOf;
    if (variants) return value(pick(variants), name, depth + 1);
    if (schema.allOf) {
      return Object.assign({}, ...schema.allOf.map((part) => value(part, name, depth + 1)));
    }
    const type = Array.isArray(schema.type) ? pick(schema.type) : schema.type;
    switch (type) {
      case "array":
        return Array.from({ length: chance(0.05) ? 120 : pick([1, 2, 3]) }, () =>
          value(schema.items ?? {}, name, depth + 1),
        );
      case "boolean":
        return chance(0.5);
      case "integer":
      case "number":
        return pick([1, 10, 100, schema.minimum ?? 0, schema.maximum ?? 5]);
      case "null":
        return null;
      case "string":
        return input.text(name, pick) ?? "hello";
      default:
        return object(schema, depth);
    }
  }

  return { chance, pick, value };
}
