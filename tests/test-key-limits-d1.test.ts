import "./support/d1-test-env";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { eq } from "drizzle-orm";
import type { LocalDatabase } from "../src/db/local";
import { broadcasts, emailSuppressions, messages } from "../src/db/schema";
import type { ApiKeyPrincipal } from "../src/lib/api-key-auth";
import { apiKeyApiServices, handleCreateApiKeyRequest } from "../src/lib/api-key-http";
import { authenticateApiKey, createApiKey } from "../src/lib/api-keys";
import { broadcastApiServices } from "../src/lib/broadcast-api-services";
import { installD1TestDatabase } from "./d1-test-helpers";
import { seedMember, seedOrg } from "./helpers/d1-seed";

const { paperBoyMcpFeedbackServices } = await import("../src/mcp/feedback-services");
let local: LocalDatabase;
let orgId: string;
let keys: Record<"live" | "test", ApiKeyPrincipal>;
beforeEach(async () => {
  local = installD1TestDatabase();
  orgId = await seedOrg(local.db);
  const actorUserId = await seedMember(local.db, [orgId], undefined, "owner");
  const key = async (environment: "live" | "test") => {
    const { rawKey } = await createApiKey({ actorUserId, environment, name: environment, orgId });
    return (await authenticateApiKey(rawKey))!;
  };
  keys = { live: await key("live"), test: await key("test") };
});
afterEach(() => local.close());

const planned = async (environment: "live" | "test") =>
  (
    await local.db
      .insert(broadcasts)
      .values({
        environment,
        from: "news@shop.example.com",
        name: "Next month",
        orgId,
        scheduledFor: new Date(Date.now() + 30 * 24 * 60 * 60 * 1_000),
        status: "scheduled",
        templateName: "News",
        templateSubject: "News",
        templateText: "News",
      })
      .returning()
  )[0].id;

const changes = {
  cancel: (key: ApiKeyPrincipal, id: string) => broadcastApiServices.cancel(key, id),
  delete: (key: ApiKeyPrincipal, id: string) => broadcastApiServices.delete(key, id),
  send: (key: ApiKeyPrincipal, id: string) => broadcastApiServices.send(key, id, undefined),
  update: (key: ApiKeyPrincipal, id: string) => broadcastApiServices.update(key, id, { name: "Changed" }),
};
for (const [name, change] of Object.entries(changes)) {
  test(`a test key cannot ${name} a live broadcast`, async () => {
    const live = await planned("live");
    const before = await local.db.select().from(broadcasts);
    expect(change(keys.test, live)).rejects.toMatchObject({ code: "BROADCAST_NOT_FOUND" });
    expect(await local.db.select().from(broadcasts)).toEqual(before);
    await change(keys.test, await planned("test"));
    await change(keys.live, live);
    expect(await local.db.select().from(broadcasts).where(eq(broadcasts.id, live))).not.toEqual(before);
  });
}

test("a test key cannot have a live recipient suppressed with a bounce", async () => {
  const report = readFileSync(new URL("fixtures/feedback/hard-bounce.eml", import.meta.url));
  await local.db.insert(messages).values({
    environment: "live",
    from: "s@shop.example.com",
    id: "11111111-1111-4111-8111-111111111111",
    orgId,
    subject: "Invoice",
    textBody: "Hello",
    to: ["hard-bounce@example.net"],
  });
  const suppressed = async () => (await local.db.select().from(emailSuppressions)).map(({ email }) => email);
  await paperBoyMcpFeedbackServices.ingest(keys.test, report).catch(() => undefined);
  expect(await suppressed()).toEqual([]);
  await paperBoyMcpFeedbackServices.ingest(keys.live, report);
  expect(await suppressed()).toEqual(["hard-bounce@example.net"]);
});

test("a refused key request says which field is wrong", async () => {
  const create = async (body: unknown, key = keys.live) => {
    const response = await handleCreateApiKeyRequest(
      new Request("https://paperboy.test/api/v1/api-keys", {
        body: JSON.stringify(body),
        headers: { "content-type": "application/json" },
        method: "POST",
      }),
      { authenticate: async () => key, services: apiKeyApiServices },
    );
    const { error } = (await response.json()) as { error?: { fields: { field: string; message: string }[] } };
    return error?.fields.map(({ field }) => field) ?? response.status;
  };
  expect(await create({ environment: "live", name: "CI", scopes: ["messages.read"] })).toBe(201);
  expect(await create({ environment: "live", name: "" })).toEqual(["name"]);
  // One kind of key cannot make the other, which used to look like a typing mistake.
  expect(await create({ environment: "test", name: "CI" })).toEqual(["environment"]);
  expect(await create({ environment: "live", name: "CI" }, keys.test)).toEqual(["environment"]);
  expect(await create({ environment: "live", name: "CI", scopes: ["emails.send"] })).toEqual(["scopes"]);
  const narrow = { ...keys.live, scopes: ["apiKeys.create", "messages.read"] as never };
  expect(await create({ environment: "live", name: "CI", scopes: ["messages.send"] }, narrow)).toEqual(["scopes"]);
  expect(await create({ environment: "live", expires_at: "2020-01-01T00:00:00Z", name: "CI" })).toEqual(["expires_at"]);
  expect(await create({ colour: "red", environment: "live", name: "CI" })).toEqual(["body"]);
});
