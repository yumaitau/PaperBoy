import "./support/d1-test-env";
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { and, eq } from "drizzle-orm";
import { installTestDatabase, type LocalDatabase } from "../src/db/local";
import { apiKeys, orgMembers } from "../src/db/schema";
import { generateApiKey } from "../src/lib/api-key-crypto";
import { seedMember, seedOrg } from "./helpers/d1-seed";

/**
 * Calls every MCP tool through the real HTTP route. A new tool is covered as
 * soon as it is registered: it must refuse a key without scopes, and refuse a
 * member's key if it changes anything.
 */

setDefaultTimeout(60_000);

const ORIGIN = "https://paperboy.example.com";
/** These describe the server and the calling key, not organisation data. */
const UNSCOPED_TOOLS = ["paperboy_get_account_context", "paperboy_list_capabilities"];

type Schema = {
  $ref?: string;
  anyOf?: Schema[];
  const?: unknown;
  default?: unknown;
  enum?: unknown[];
  format?: string;
  items?: Schema;
  minItems?: number;
  minLength?: number;
  minimum?: number;
  oneOf?: Schema[];
  properties?: Record<string, Schema>;
  required?: string[];
  type?: string | string[];
};
type Tool = {
  annotations?: { readOnlyHint?: boolean };
  inputSchema: Schema & { $defs?: Record<string, Schema> };
  name: string;
};

/** Arguments a schema alone cannot express: "provide at least one of ...". */
const EXTRA_ARGUMENTS: Record<string, Record<string, unknown>> = {
  paperboy_create_template: { text: "Hello" },
  paperboy_ingest_feedback: { rawReportBase64: Buffer.from("report").toString("base64") },
  paperboy_send_email: { subject: "Hello", text: "Hello" },
  paperboy_send_email_batch: {
    emails: [
      { from: "a@example.com", subject: "Hello", text: "Hello", to: "b@example.com" },
    ],
  },
  paperboy_send_event: { email: "reader@example.com" },
  paperboy_update_automation: { name: "Renamed" },
  paperboy_update_broadcast: { name: "Renamed" },
  paperboy_update_contact: { name: "Renamed" },
  paperboy_update_event: { name: "user.renamed" },
  paperboy_update_org_contact: { firstName: "Ada" },
  paperboy_update_outbound_providers: { defaultProvider: "smtp" },
  paperboy_update_rate_limits: { liveLimitPerMinute: 10 },
  paperboy_update_suppression: { reason: "manual" },
  paperboy_update_template: { name: "Renamed" },
  paperboy_update_topic: { name: "Renamed" },
  paperboy_update_webhook: { enabled: true },
};

/** The smallest value that satisfies a tool's published JSON schema. */
function sample(schema: Schema, defs: Record<string, Schema>, name = ""): unknown {
  if (schema.$ref) return sample(defs[schema.$ref.split("/").at(-1)!], defs, name);
  if (schema.const !== undefined) return schema.const;
  if (schema.enum) return schema.enum[0];
  if (schema.default !== undefined) return schema.default;
  const [variant] = schema.anyOf ?? schema.oneOf ?? [];
  if (variant) return sample(variant, defs, name);
  switch (Array.isArray(schema.type) ? schema.type[0] : schema.type) {
    case "object":
      return Object.fromEntries(
        (schema.required ?? []).map((key) => [
          key,
          sample(schema.properties?.[key] ?? {}, defs, key),
        ]),
      );
    case "array":
      return Array.from({ length: Math.max(1, schema.minItems ?? 1) }, () =>
        sample(schema.items ?? {}, defs, name),
      );
    case "integer":
    case "number":
      return schema.minimum ?? 1;
    case "boolean":
      return true;
  }
  if (schema.format === "uuid" || /id$/i.test(name)) return crypto.randomUUID();
  if (schema.format === "date-time") return "2030-01-01T00:00:00Z";
  if (schema.format === "uri" || /url$/i.test(name)) return "https://example.com/hook";
  if (/email|^to$|^from$/i.test(name)) return "reader@example.com";
  return "sample".padEnd(schema.minLength ?? 1, "x");
}

let local: LocalDatabase;
let orgId: string;
let userId: string;
let tools: Tool[];
const previousPublicUrl = process.env.PAPERBOY_PUBLIC_URL;

async function createKey(scopes: string[] | null): Promise<string> {
  const generated = generateApiKey("live");
  await local.db.insert(apiKeys).values({
    createdByUserId: userId,
    environment: "live",
    keyHash: generated.keyHash,
    keyId: generated.keyId,
    name: "MCP",
    orgId,
    scopes,
  });
  return generated.rawKey;
}

async function rpc(key: string, method: string, params: object) {
  const { POST } = await import("../src/app/api/mcp/route");
  const response = await POST(
    new Request(`${ORIGIN}/api/mcp`, {
      body: JSON.stringify({ id: 1, jsonrpc: "2.0", method, params }),
      headers: {
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${key}`,
        "content-type": "application/json",
      },
      method: "POST",
    }),
  );
  const text = await response.text();
  const event = text.split("\n").find((line) => line.startsWith("data:"));
  return JSON.parse(event ? event.slice("data:".length) : text);
}

/** Tools that did anything other than refuse this key for lack of permission. */
async function notRefused(key: string, names: Tool[]): Promise<string[]> {
  const unexpected: string[] = [];
  for (const tool of names) {
    const { result, error } = await rpc(key, "tools/call", {
      arguments: {
        ...(sample(tool.inputSchema, tool.inputSchema.$defs ?? {}) as object),
        ...EXTRA_ARGUMENTS[tool.name],
      },
      name: tool.name,
    });
    const text: string = result?.content?.[0]?.text ?? JSON.stringify(error);
    const refused =
      result?.isError &&
      /scope|does not (?:allow|grant)|not granted|permission|owner or admin/i.test(text);
    if (!refused) unexpected.push(`${tool.name}: ${text.slice(0, 160)}`);
  }
  return unexpected;
}

beforeAll(async () => {
  process.env.PAPERBOY_PUBLIC_URL = ORIGIN;
  local = installTestDatabase();
  orgId = await seedOrg(local.db);
  userId = await seedMember(local.db, [orgId], undefined, "owner");
  tools = (await rpc(await createKey(null), "tools/list", {})).result.tools;
});
afterAll(() => {
  if (previousPublicUrl === undefined) delete process.env.PAPERBOY_PUBLIC_URL;
  else process.env.PAPERBOY_PUBLIC_URL = previousPublicUrl;
  local.close();
});

test("every tool refuses a key that was granted no scopes", async () => {
  expect(tools.length).toBeGreaterThan(100);
  const scoped = tools.filter(({ name }) => !UNSCOPED_TOOLS.includes(name));
  expect(scoped).toHaveLength(tools.length - UNSCOPED_TOOLS.length);
  expect(await notRefused(await createKey([]), scoped)).toEqual([]);
});

test("a member's unrestricted key cannot call any tool that changes something", async () => {
  await local.db
    .update(orgMembers)
    .set({ role: "member" })
    .where(and(eq(orgMembers.orgId, orgId), eq(orgMembers.userId, userId)));
  const mutating = tools.filter(({ annotations }) => annotations?.readOnlyHint !== true);
  expect(mutating.length).toBeGreaterThan(50);
  expect(await notRefused(await createKey(null), mutating)).toEqual([]);
});
