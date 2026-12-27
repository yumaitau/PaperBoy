import { readdirSync, readFileSync } from "node:fs";
import { z } from "zod";
import type { FuzzSchema } from "./api-fuzz";

/**
 * Calls the real route files and checks every response against openapi.yaml.
 * The published SDKs are generated from that file, so an undocumented status or
 * a body of a different shape is a bug for their users even if nothing throws.
 */

const METHODS = ["get", "post", "put", "patch", "delete"] as const;
type JsonSchema = Record<string, unknown>;
type ResponseSpec = { $ref?: string; content?: Record<string, { schema?: JsonSchema }> };
type ParameterSpec = { $ref?: string; in: string; name: string; schema: FuzzSchema };
type OperationSpec = {
  parameters?: ParameterSpec[];
  requestBody?: { content: Record<string, { schema?: FuzzSchema }> };
  responses: Record<string, ResponseSpec>;
  security?: unknown[];
};
type Spec = {
  components: {
    parameters: Record<string, ParameterSpec>;
    responses: Record<string, ResponseSpec>;
    schemas: Record<string, FuzzSchema>;
  };
  paths: Record<string, Partial<Record<(typeof METHODS)[number], OperationSpec>>>;
};
type RouteModule = Record<
  string,
  (request: Request, context: { params: Promise<Record<string, string>> }) => Promise<Response>
>;

const root = new URL("../../", import.meta.url);

/** Zod reads local refs from `$defs` and has no equivalent of `not`. */
function toZodInput(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(toZodInput);
  if (!schema || typeof schema !== "object") return schema;
  return Object.fromEntries(
    Object.entries(schema)
      .filter(([key, value]) => key !== "not" || typeof value !== "object")
      .map(([key, value]) => [
        key,
        key === "$ref" && typeof value === "string"
          ? value.replace("#/components/schemas/", "#/$defs/")
          : toZodInput(value),
      ]),
  );
}

type Pattern = { keys: string[]; literals: number; regex: RegExp };

function toPattern(template: string, parameter: RegExp): Pattern {
  const keys: string[] = [];
  const source = template
    .split(parameter)
    .map((part, index) => {
      if (index % 2 === 0) return part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      keys.push(part);
      return "([^/]+)";
    })
    .join("");
  return {
    keys,
    literals: template.replace(parameter, "").length,
    regex: new RegExp(`^${source}$`),
  };
}

function loadRoutes(): (Pattern & { file: string })[] {
  const app = Bun.fileURLToPath(new URL("src/app/", root));
  return readdirSync(app, { recursive: true })
    .map(String)
    .filter((file) => /^(api\/v1|c|o)\/.*\/?route\.ts$/.test(file))
    .map((file) => ({
      ...toPattern(`/${file.replace(/\/route\.ts$/, "")}`, /\[([^\]]+)\]/g),
      file: `${app}${file}`,
    }))
    .sort((a, b) => a.keys.length - b.keys.length || b.literals - a.literals);
}

export type ContractCall = {
  body?: BodyInit | object;
  headers?: Record<string, string>;
  /** Bearer key; null sends no Authorization header. */
  key?: string | null;
  /** Expected status; defaults to any 2xx. "documented" is any in the spec below 500. */
  status?: number | "documented";
};

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/i;

export function createContractClient(options: {
  key: string;
  origin: string;
  /** A key of another organisation, which must never reach this one's records. */
  strangerKey: string;
}) {
  const spec = Bun.YAML.parse(
    readFileSync(new URL("openapi.yaml", root), "utf8"),
  ) as Spec;
  const $defs = toZodInput(spec.components.schemas) as JsonSchema;
  const operations = Object.keys(spec.paths)
    .map((template) => ({ ...toPattern(template, /\{([^}]+)\}/g), template }))
    .sort((a, b) => a.keys.length - b.keys.length || b.literals - a.literals);
  const routes = loadRoutes();
  const covered = new Set<string>();
  /** Compiling a schema takes far longer than using it. */
  const validators = new Map<object, z.ZodType>();
  const problems: string[] = [];
  /** The last JSON body that each operation accepted. */
  const accepted = new Map<string, { body: JsonSchema; schema: FuzzSchema; target: string }>();
  let strangersRefused = 0;

  function mistakes(value: unknown, holder: { schema?: unknown }): string[] {
    let validator = validators.get(holder);
    if (!validator) {
      validator = z.fromJSONSchema({ ...(toZodInput(holder.schema) as JsonSchema), $defs } as never);
      validators.set(holder, validator);
    }
    const issues = validator.safeParse(value).error?.issues ?? [];
    return issues.map((issue) => `${issue.path.join(".") || "body"}: ${issue.message}`);
  }

  /** What PaperBoy accepts, a client made from the spec has to be able to send. */
  function checkAccepted(method: string, target: string, body: unknown): void {
    const path = new URL(target, options.origin).pathname;
    const template = operations.find(({ regex }) => regex.test(path))?.template;
    const media = template
      ? spec.paths[template][method.toLowerCase() as (typeof METHODS)[number]]?.requestBody?.content["application/json"]
      : undefined;
    if (!media?.schema) return;
    accepted.set(`${method} ${template}`, { body: body as JsonSchema, schema: media.schema, target });
    for (const mistake of mistakes(body, media)) {
      problems.push(`${method} ${template}: accepted, but the spec does not allow it: ${mistake}`);
    }
  }

  function check(method: string, path: string, response: Response, text: string): void {
    const template = operations.find(({ regex }) => regex.test(path))?.template;
    const operation = template
      ? spec.paths[template][method.toLowerCase() as (typeof METHODS)[number]]
      : undefined;
    const label = `${method} ${template ?? path} ${response.status}`;
    if (!template || !operation) {
      problems.push(`${label}: operation is not documented`);
      return;
    }
    covered.add(`${method} ${template}`);

    let documented = operation.responses[response.status];
    if (documented?.$ref) {
      documented = spec.components.responses[documented.$ref.split("/").at(-1)!];
    }
    if (!documented) {
      problems.push(
        `${label}: status is not documented (has ${Object.keys(operation.responses).join(", ")}): ${text.slice(0, 160)}`,
      );
      return;
    }
    if (!documented.content) {
      if (text) problems.push(`${label}: documented without a body, got ${text.slice(0, 80)}`);
      return;
    }

    const type = (response.headers.get("content-type") ?? "").split(";")[0].trim();
    const media = documented.content[type] ?? documented.content["*/*"];
    if (!media) {
      problems.push(
        `${label}: content type ${type || "(none)"} is not documented (has ${Object.keys(documented.content).join(", ")})`,
      );
      return;
    }
    if (type !== "application/json" || !media.schema) return;
    problems.push(...mistakes(JSON.parse(text), media).map((mistake) => `${label}: ${mistake}`));
  }

  async function send(method: string, target: string, input: ContractCall = {}): Promise<Response> {
    const url = new URL(target, options.origin);
    const route = routes.find(({ regex }) => regex.test(url.pathname));
    if (!route) throw new Error(`No route file serves ${url.pathname}`);
    const handler = ((await import(route.file)) as RouteModule)[method];
    if (!handler) throw new Error(`${route.file} does not export ${method}`);

    const { body, key = options.key } = input;
    const raw =
      body === undefined ||
      typeof body === "string" ||
      body instanceof FormData ||
      body instanceof Uint8Array;
    const headers = new Headers(input.headers);
    if (key) headers.set("authorization", `Bearer ${key}`);
    if (!raw && !headers.has("content-type")) headers.set("content-type", "application/json");

    const values = route.regex.exec(url.pathname)!.slice(1);
    return handler(
      new Request(url, {
        body: raw ? (body as BodyInit | undefined) : JSON.stringify(body),
        headers,
        method,
      }),
      {
        params: Promise.resolve(
          Object.fromEntries(
            route.keys.map((name, index) => [name, decodeURIComponent(values[index])]),
          ),
        ),
      },
    );
  }

  /**
   * Try a request with a stranger's key before its owner makes it. The owner's
   * own success then shows that the request was sound and changed nothing.
   */
  async function refuseStranger(method: string, target: string, input: ContractCall) {
    const mentioned = `${target} ${typeof input.body === "object" ? JSON.stringify(input.body) : (input.body ?? "")}`;
    const key = input.key === undefined ? options.key : input.key;
    if (!key || input.status !== undefined || !UUID.test(mentioned)) return;
    const response = await send(method, target, { ...input, key: options.strangerKey });
    const text = await response.text();
    // A filter that names somebody else's record may also just match nothing.
    const isFilter = method === "GET" && !UUID.test(target.split("?")[0]);
    const empty = isFilter && response.ok && JSON.parse(text).data?.length === 0;
    if (empty || (response.status >= 400 && response.status < 500)) strangersRefused += 1;
    else problems.push(`${method} ${target}: another organisation got ${response.status}: ${text.slice(0, 240)}`);
  }

  // Responses are loosely typed: their shape is what the spec check verifies.
  async function call(method: string, target: string, input: ContractCall = {}): Promise<any> {
    await refuseStranger(method, target, input);
    const response = await send(method, target, input);
    const text = await response.text();
    check(method, new URL(target, options.origin).pathname, response, text);
    const { body } = input;
    if (response.ok && body && Object.getPrototypeOf(body) === Object.prototype) {
      checkAccepted(method, target, body);
    }
    const expected =
      input.status === undefined
        ? response.ok
        : input.status === "documented"
          ? response.status < 500
          : response.status === input.status;
    if (!expected) {
      problems.push(
        `${method} ${target}: expected ${input.status ?? "success"}, got ${response.status}: ${text.slice(0, 240)}`,
      );
    }
    const json = response.headers.get("content-type")?.includes("json");
    return json && text ? JSON.parse(text) : text;
  }

  /** Leaves out each field that the spec requires, which should then be refused. */
  async function checkRequired(): Promise<number> {
    let refused = 0;
    for (const [operation, { body, schema, target }] of [...accepted]) {
      const [method] = operation.split(" ");
      const named = schema.$ref ? spec.components.schemas[schema.$ref.split("/").at(-1)!] : schema;
      for (const field of (named.required as string[] | undefined) ?? []) {
        const response = await send(method, target, { body: { ...body, [field]: undefined } });
        if (response.ok) problems.push(`${operation}: ${field} is required by the spec but not by PaperBoy`);
        else refused += 1;
      }
    }
    return refused;
  }

  return {
    call,
    checkRequired,
    /** Every documented operation, with placeholder path parameters filled in. */
    operations: operations.flatMap(({ template }) =>
      METHODS.flatMap((method) => {
        const operation = spec.paths[template][method];
        if (!operation) return [];
        return {
          bodies: operation.requestBody?.content ?? {},
          bodyTypes: Object.keys(operation.requestBody?.content ?? {}),
          isPublic: operation.security?.length === 0,
          method: method.toUpperCase(),
          query: (operation.parameters ?? [])
            .map((entry) =>
              entry.$ref ? spec.components.parameters[entry.$ref.split("/").at(-1)!] : entry,
            )
            .filter((entry) => entry.in === "query"),
          template,
          path: template.replace(/\{[^}]+\}/g, () => crypto.randomUUID()),
        };
      }),
    ),
    problems,
    schemas: spec.components.schemas,
    send,
    strangersRefused: () => strangersRefused,
    uncovered: () =>
      operations
        .flatMap(({ template }) =>
          METHODS.filter((method) => spec.paths[template][method]).map(
            (method) => `${method.toUpperCase()} ${template}`,
          ),
        )
        .filter((operation) => !covered.has(operation))
        .sort(),
  };
}
