import "./support/d1-test-env";
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { randomUUID } from "node:crypto";
import type { LocalDatabase } from "../src/db/local";
import { requestLogs } from "../src/db/schema";
import { createApiKey } from "../src/lib/api-keys";
import { flushJobDispatches, runWithExecutionContext } from "../src/lib/job-queue";
import {
  deleteExpiredRequestLogs,
  listRequestLogs,
  recordApiLog,
  RequestLogError,
  withApiLog,
} from "../src/lib/request-logs";
import { installD1TestDatabase, seedOrgUsers } from "./d1-test-helpers";

let local: LocalDatabase;

beforeEach(() => {
  local = installD1TestDatabase();
});
afterEach(() => local.close());

test("listRequestLogs paginates forward with after and backward with before in newest-first order", async () => {
  const orgId = randomUUID();
  const adminId = randomUUID();
  await seedOrgUsers(local, {
    members: [{ orgId, role: "admin", userId: adminId }],
    orgs: [orgId],
  });

  // 5 entries including two sharing the exact same timestamp to verify UUID tie-breaking.
  const seeded = [
    { createdAt: new Date("2026-10-01T00:01:00.000Z"), id: "00000000-0000-4000-8000-000000000001", path: "/1" },
    { createdAt: new Date("2026-10-01T00:02:00.000Z"), id: "00000000-0000-4000-8000-000000000002", path: "/2" },
    { createdAt: new Date("2026-10-01T00:02:00.000Z"), id: "00000000-0000-4000-8000-000000000003", path: "/3" },
    { createdAt: new Date("2026-10-01T00:03:00.000Z"), id: "00000000-0000-4000-8000-000000000004", path: "/4" },
    { createdAt: new Date("2026-10-01T00:04:00.000Z"), id: "00000000-0000-4000-8000-000000000005", path: "/5" },
  ];
  await local.seed.insert(requestLogs).values(
    seeded.map((entry) => ({
      createdAt: entry.createdAt,
      durationMs: 10,
      id: entry.id,
      method: "GET",
      orgId,
      path: entry.path,
      status: 200,
    })),
  );

  // Page 1 (newest first): /5, /4
  const page1 = await listRequestLogs({ actorUserId: adminId, limit: 2, orgId });
  expect(page1.map((row) => row.path)).toEqual(["/5", "/4"]);

  // Page 2 via after=/4: /3, /2
  const page2 = await listRequestLogs({
    actorUserId: adminId,
    after: page1[1].id,
    limit: 2,
    orgId,
  });
  expect(page2.map((row) => row.path)).toEqual(["/3", "/2"]);

  // Page 3 via after=/2: /1
  const page3 = await listRequestLogs({
    actorUserId: adminId,
    after: page2[1].id,
    limit: 2,
    orgId,
  });
  expect(page3.map((row) => row.path)).toEqual(["/1"]);

  // Going back from /1 with before=/1 must return /3, /2 (newest first), NOT /4, /5!
  const backToPage2 = await listRequestLogs({
    actorUserId: adminId,
    before: page3[0].id,
    limit: 2,
    orgId,
  });
  expect(backToPage2.map((row) => row.path)).toEqual(["/3", "/2"]);

  // Going back from /3 with before=/3 must return /5, /4 (newest first).
  const backToPage1 = await listRequestLogs({
    actorUserId: adminId,
    before: backToPage2[0].id,
    limit: 2,
    orgId,
  });
  expect(backToPage1.map((row) => row.path)).toEqual(["/5", "/4"]);

  // Combining after and before is rejected explicitly.
  await expect(
    listRequestLogs({
      actorUserId: adminId,
      after: page1[1].id,
      before: page3[0].id,
      limit: 2,
      orgId,
    }),
  ).rejects.toMatchObject({
    code: "VALIDATION_ERROR",
    name: RequestLogError.name,
  });
});

test("withApiLog registers persistence with ExecutionContext.waitUntil and redacts secret query params", async () => {
  const orgId = randomUUID();
  const adminId = randomUUID();
  await seedOrgUsers(local, {
    members: [{ orgId, role: "admin", userId: adminId }],
    orgs: [orgId],
  });
  const key = await createApiKey({
    actorUserId: adminId,
    environment: "live",
    name: "Log test key",
    orgId,
  });
  const apiKeyId = key.id;

  const waited: Promise<unknown>[] = [];
  const ctx = {
    passThroughOnException() {},
    props: {},
    waitUntil(promise: Promise<unknown>) {
      waited.push(promise);
    },
  } as unknown as ExecutionContext;

  const response = await runWithExecutionContext(ctx, () =>
    withApiLog(
      new Request(
        "https://paperboy.test/api/v1/emails/download?token=super-secret-value&limit=10&Signature=abc&code=oauth-code&refresh_token=rt-1&client_secret=cs-1&session=s-1",
        { headers: { "user-agent": "paperboy-test/1.0" }, method: "GET" },
      ),
      {
        authenticate: async () => ({
          actorUserId: adminId,
          apiKeyId,
          environment: "live",
          orgId,
          scopes: null,
        }),
      },
      async () => Response.json({ ok: true }, { status: 200 }),
    ),
  );

  expect(response.status).toBe(200);
  expect(waited.length).toBe(1);
  await Promise.all(waited);
  await flushJobDispatches();

  const rows = await listRequestLogs({ actorUserId: adminId, limit: 10, orgId });
  expect(rows).toHaveLength(1);
  expect(rows[0]?.path).toBe(
    "/api/v1/emails/download?token=REDACTED&limit=10&Signature=REDACTED&code=REDACTED&refresh_token=REDACTED&client_secret=REDACTED&session=REDACTED",
  );
  expect(rows[0]?.status).toBe(200);
  expect(rows[0]?.environment).toBe("live");

  // Relative URLs redact sensitive query params and control characters are stripped.
  const relativeRequest = {
    headers: { get: (name: string) => (name.toLowerCase() === "user-agent" ? "paperboy\r\ninjected/1.0" : null) },
    method: "GET",
    url: "/api/v1/emails?api_key=raw-secret&page=2",
  } as unknown as Request;
  await runWithExecutionContext(ctx, () =>
    withApiLog(
      relativeRequest,
      {
        authenticate: async () => ({
          actorUserId: adminId,
          apiKeyId,
          environment: "live",
          orgId,
          scopes: null,
        }),
      },
      async () => Response.json({ ok: true }, { status: 200 }),
    ),
  );
  await Promise.all(waited);
  await flushJobDispatches();

  await recordApiLog({
    apiKeyId,
    durationMs: 5,
    environment: "live",
    method: "GET",
    orgId,
    path: "/api/v1/emails\r\nX-Injected: 1",
    status: 200,
    userAgent: "ua\u0000test",
  });

  const allRows = await listRequestLogs({ actorUserId: adminId, limit: 10, orgId });
  expect(allRows.some((r) => r.path.includes("raw-secret"))).toBe(false);
  expect(
    allRows.some(
      (r) => r.path === "/api/v1/emails?api_key=REDACTED&page=2",
    ),
  ).toBe(true);
  expect(
    allRows.every(
      (r) =>
        !/[\u0000-\u001f\u007f]/.test(r.path) &&
        (!r.userAgent || !/[\u0000-\u001f\u007f]/.test(r.userAgent)),
    ),
  ).toBe(true);
});

test("requests without a valid key are not stored", async () => {
  const response = await withApiLog(
    new Request("https://paperboy.example.com/api/v1/emails", {
      headers: { "user-agent": "scanner" },
    }),
    { authenticate: async () => null },
    async () => new Response(null, { status: 401 }),
  );
  await flushJobDispatches();
  expect(response.status).toBe(401);
  expect(await local.db.select().from(requestLogs)).toHaveLength(0);
});

test("request logs are kept unless a valid retention is set, then aged out per batch", async () => {
  const orgIds = [randomUUID(), randomUUID()];
  await seedOrgUsers(local, {
    members: orgIds.map((orgId) => ({ orgId, role: "admin", userId: randomUUID() })),
    orgs: orgIds,
  });
  const now = new Date("2030-06-01T00:00:00Z");
  const daysAgo = (days: number) => new Date(now.getTime() - days * 86_400_000);
  const log = (orgId: string, days: number) => ({
    createdAt: daysAgo(days),
    durationMs: 1,
    method: "GET",
    orgId,
    path: "/api/v1/emails",
    status: 200,
  });
  await local.seed.insert(requestLogs).values([
    ...Array.from({ length: 1_100 }, () => log(orgIds[0], 100)),
    log(orgIds[0], 29),
    log(orgIds[1], 31),
  ]);
  const remaining = async () => (await local.db.select().from(requestLogs)).length;
  const run = (value?: string) =>
    deleteExpiredRequestLogs({
      environment: { PAPERBOY_REQUEST_LOG_RETENTION_DAYS: value },
      now,
    });

  const logged = spyOn(console, "error").mockImplementation(() => {});
  for (const value of [undefined, "", "0", "-1", "30 days", "1.5", "1e3"]) await run(value);
  expect(await remaining()).toBe(1_102);
  expect(logged).toHaveBeenCalledTimes(5);
  logged.mockRestore();

  await run("30");
  expect(await remaining()).toBe(102);
  await run("30");
  const [kept, ...others] = await local.db.select().from(requestLogs);
  expect(others).toEqual([]);
  expect(kept.createdAt).toEqual(daysAgo(29));
});
