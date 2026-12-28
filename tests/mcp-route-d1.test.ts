import "./support/d1-test-env";
import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import type { LocalDatabase } from "../src/db/local";
import { createApiKey } from "../src/lib/api-keys";
import { installD1TestDatabase } from "./d1-test-helpers";
import { seedMember, seedOrg } from "./helpers/d1-seed";
import { frameworkRequest } from "./support/framework-request";

/** The one address behind which all the agent tools are, asked as anybody might. */
const ORIGIN = "https://paperboy.test";
let local: LocalDatabase;
let key: string;
let log: ReturnType<typeof spyOn>;
let route: typeof import("../src/app/api/mcp/route");

beforeAll(async () => {
  log = spyOn(console, "error").mockImplementation(() => undefined);
  route = await import("../src/app/api/mcp/route");
  local = installD1TestDatabase();
  const orgId = await seedOrg(local.db);
  const actorUserId = await seedMember(local.db, [orgId], undefined, "owner");
  key = (await createApiKey({ actorUserId, environment: "live", name: "Agent", orgId })).rawKey;
});
afterAll(() => {
  log.mockRestore();
  local.close();
});

const rpc = (method: string, params: object = {}) =>
  JSON.stringify({ id: 1, jsonrpc: "2.0", method, params });
const HELLO = rpc("initialize", {
  capabilities: {},
  clientInfo: { name: "test", version: "1" },
  protocolVersion: "2025-06-18",
});

async function ask(
  { body = HELLO, headers = {}, method = "POST" }: {
    body?: string | null;
    headers?: Record<string, string>;
    method?: "DELETE" | "GET" | "POST";
  } = {},
  as: string | null = key,
) {
  const request = new Request(`${ORIGIN}/api/mcp`, {
    body: method === "GET" ? null : body,
    headers: {
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
      ...(as === null ? {} : { authorization: `Bearer ${as}` }),
      ...headers,
    },
    method,
  });
  const response = await route[method](frameworkRequest(request));
  return { headers: response.headers, status: response.status, text: await response.text() };
}

test("a client with a key can start and see the tools", async () => {
  const hello = await ask();
  expect(hello.status).toBe(200);
  expect(hello.text).toContain('"protocolVersion":"2025-06-18"');
  const tools = await ask({ body: rpc("tools/list") });
  expect(tools.text.match(/"name":"paperboy_/g)!.length).toBeGreaterThan(100);
  const called = await ask({
    body: rpc("tools/call", { arguments: {}, name: "paperboy_list_audiences" }),
  });
  expect(called.text).toContain('"audiences":[]');
});

test("the tool list is no longer than it has to be, and tools still check what they get", async () => {
  const { text } = await ask({ body: rpc("tools/list") });
  // Agents load all of it at the start of each session. It was 410 KB.
  expect(text.length).toBeLessThan(240_000);
  // Written out next to each time and ID, in either order.
  expect(text).not.toMatch(/"format":"(?:date-time|uuid)","pattern"|"pattern":"(?:[^"\\\\]|\\\\.)*","format":"(?:date-time|uuid)"/);
  // What only a pattern can say is still there.
  expect(text).toContain('"pattern":"^[A-Za-z0-9_]{1,50}$"');

  const call = async (name: string, args: object) =>
    (await ask({ body: rpc("tools/call", { arguments: args, name }) })).text;
  expect(await call("paperboy_get_audience", { audienceId: "not-an-id" })).toMatch(/audienceId: Invalid UUID/);
  const email = { from: "a@example.com", subject: "x", text: "x", to: "b@example.net" };
  expect(await call("paperboy_send_email", { ...email, scheduled_at: "tomorrow-ish" })).toMatch(
    /scheduled_at: Invalid ISO datetime/,
  );
});

test("nothing is said to anybody without a key", async () => {
  for (const [method, body] of [["POST", HELLO], ["POST", rpc("tools/list")], ["GET", null], ["DELETE", null]] as const) {
    for (const as of [null, "", "pb_live_wrong", `${key}x`]) {
      const reply = await ask({ body, method }, as);
      expect(reply.status).toBe(401);
      expect(reply.headers.get("www-authenticate")).toContain("Bearer");
      expect(reply.text).not.toContain("paperboy_");
    }
  }
});

test("a page on another site cannot ask, whatever key it has", async () => {
  for (const origin of ["https://evil.example", "http://paperboy.test", "https://paperboy.test.evil.example", "null", "x"]) {
    expect((await ask({ headers: { origin } })).status).toBe(403);
  }
  expect((await ask({ headers: { origin: ORIGIN } })).status).toBe(200);
});

test("requests that make no sense get a plain refusal and are never kept", async () => {
  const cases: [number, Parameters<typeof ask>[0]][] = [
    [400, { body: "{" }],
    [400, { body: "" }],
    [405, { method: "GET" }],
    [405, { body: null, method: "DELETE" }],
    [406, { headers: { accept: "application/json" } }],
    [413, { headers: { "content-length": String(1024 ** 3) } }],
    [413, { body: `"${"x".repeat(21 * 1024 * 1024)}"` }],
    [415, { headers: { "content-type": "text/plain" } }],
  ];
  for (const [status, request] of cases) {
    const reply = await ask(request);
    expect(reply.status).toBe(status);
    expect(reply.headers.get("cache-control")).toBe("no-store");
    expect(reply.headers.get("x-content-type-options")).toBe("nosniff");
  }
});
