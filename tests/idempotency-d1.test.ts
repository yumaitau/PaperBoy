import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { installTestDatabase, type LocalDatabase } from "../src/db/local";
import { apiKeys, messages, orgMembers, orgs, users } from "../src/db/schema";
import { generateApiKey } from "../src/lib/api-key-crypto";
import { handleSendEmailRequest } from "../src/lib/email-http";
import { queueEmail } from "../src/lib/messages";

let local: LocalDatabase;
beforeEach(() => {
  local = installTestDatabase();
});
afterEach(() => {
  setSystemTime();
  local.close();
});

test("parallel HTTP idempotency is API-key scoped and expires after 24 hours", async () => {
  const { db } = local;
  const orgId = randomUUID();
  const userId = `idempotency-user-${randomUUID()}`;
  const firstKey = generateApiKey("test");
  const secondKey = generateApiKey("test");
  const firstApiKeyId = randomUUID();
  const secondApiKeyId = randomUUID();
  const principals = new Map([
    [firstKey.rawKey, { actorUserId: userId, apiKeyId: firstApiKeyId, environment: "test" as const, orgId }],
    [secondKey.rawKey, { actorUserId: userId, apiKeyId: secondApiKeyId, environment: "test" as const, orgId }],
  ]);
  const dependencies = {
    authenticate: async (request: Request) => {
      const authorization = request.headers.get("authorization");
      return authorization?.startsWith("Bearer ")
        ? principals.get(authorization.slice("Bearer ".length)) ?? null
        : null;
    },
    queue: queueEmail,
  } as unknown as Parameters<typeof handleSendEmailRequest>[1];
  const request = (body: unknown, rawKey: string, headers: Record<string, string> = {}) =>
    new Request("https://paperboy.test/api/v1/emails", {
      body: JSON.stringify(body),
      headers: {
        Authorization: `Bearer ${rawKey}`,
        "Content-Type": "application/json",
        ...headers,
      },
      method: "POST",
    });
  const payload = {
    from: "news@example.com",
    subject: "Parallel proof",
    text: "One provider-neutral message.",
    to: "reader@example.net",
  };
  const idempotencyKey = `parallel-${randomUUID()}`;

  await db.insert(orgs).values({ id: orgId, name: "Idempotency tenant" });
  await db.insert(users).values({
    email: `${randomUUID()}@example.com`,
    id: userId,
    name: "Idempotency operator",
    timezone: "Australia/Sydney",
  });
  await db.insert(orgMembers).values({ orgId, role: "admin", userId });
  await db.insert(apiKeys).values([
    { createdByUserId: userId, environment: "test", id: firstApiKeyId, keyHash: firstKey.keyHash, keyId: firstKey.keyId, name: "First key", orgId },
    { createdByUserId: userId, environment: "test", id: secondApiKeyId, keyHash: secondKey.keyHash, keyId: secondKey.keyId, name: "Second key", orgId },
  ]);

  const [headerResponse, jsonResponse] = await Promise.all([
    handleSendEmailRequest(request(payload, firstKey.rawKey, { "Idempotency-Key": idempotencyKey }), dependencies),
    handleSendEmailRequest(request({ ...payload, idempotency_key: idempotencyKey }, firstKey.rawKey), dependencies),
  ]);
  const [headerBody, jsonBody]: any[] = await Promise.all([headerResponse.json(), jsonResponse.json()]);
  expect(headerResponse.status).toBe(200);
  expect(jsonResponse.status).toBe(200);
  expect(headerBody.id).toBe(jsonBody.id);
  expect(
    await db
      .select({ id: messages.id })
      .from(messages)
      .where(and(eq(messages.apiKeyId, firstApiKeyId), eq(messages.idempotencyKey, idempotencyKey))),
  ).toHaveLength(1);

  const conflict = await handleSendEmailRequest(
    request({ ...payload, subject: "Conflicting body" }, firstKey.rawKey, { "Idempotency-Key": idempotencyKey }),
    dependencies,
  );
  expect(conflict.status).toBe(409);
  expect(((await conflict.json()) as any).error.code).toBe("idempotency_conflict");

  const otherKeyResponse = await handleSendEmailRequest(
    request({ ...payload, subject: "Other API key" }, secondKey.rawKey, { "Idempotency-Key": idempotencyKey }),
    dependencies,
  );
  expect(otherKeyResponse.status).toBe(200);
  expect(((await otherKeyResponse.json()) as any).id).not.toBe(headerBody.id);

  await db
    .update(messages)
    .set({ createdAt: new Date("2000-01-01T00:00:00.000Z") })
    .where(eq(messages.id, headerBody.id));
  const expiredReuse = await handleSendEmailRequest(
    request({ ...payload, subject: "Reused after expiry" }, firstKey.rawKey, { "Idempotency-Key": idempotencyKey }),
    dependencies,
  );
  const expiredReuseBody: any = await expiredReuse.json();
  expect(expiredReuse.status).toBe(200);
  expect(expiredReuseBody.id).not.toBe(headerBody.id);

  const firstKeyRows = await db
    .select({ id: messages.id, idempotencyKey: messages.idempotencyKey, requestHash: messages.requestHash })
    .from(messages)
    .where(eq(messages.apiKeyId, firstApiKeyId));
  expect(firstKeyRows).toHaveLength(2);
  expect(firstKeyRows.find((row) => row.id === headerBody.id)).toEqual({
    id: headerBody.id,
    idempotencyKey: null,
    requestHash: null,
  });
  const activeRow = firstKeyRows.find((row) => row.id === expiredReuseBody.id);
  expect(activeRow?.idempotencyKey).toBe(idempotencyKey);
  expect(activeRow?.requestHash ?? "").toMatch(/^[0-9a-f]{64}$/);

  const now = new Date();
  for (const offset of [120_000, 30_000, -30_000]) {
    setSystemTime(now);
    const scheduledAt = new Date(now.getTime() + offset);
    const scheduledPayload = { ...payload, scheduled_at: scheduledAt.toISOString() };
    const scheduledKey = `scheduled-${randomUUID()}`;
    const send = (body: unknown) =>
      handleSendEmailRequest(request(body, secondKey.rawKey, { "Idempotency-Key": scheduledKey }), dependencies);
    const initial = await send(scheduledPayload);
    expect(initial.status).toBe(200);
    const initialBody: any = await initial.json();
    for (const elapsed of [60_000, 180_000]) {
      setSystemTime(new Date(now.getTime() + elapsed));
      const replay = await send(scheduledPayload);
      expect(replay.status).toBe(200);
      expect(((await replay.json()) as any).id).toBe(initialBody.id);
    }
    const changed = await send({
      ...scheduledPayload,
      scheduled_at: new Date(scheduledAt.getTime() + 1_000).toISOString(),
    });
    expect(changed.status).toBe(409);
    expect(((await changed.json()) as any).error.code).toBe("idempotency_conflict");
    const rows = await db
      .select({ id: messages.id, scheduledAt: messages.scheduledAt, nextAttemptAt: messages.nextAttemptAt })
      .from(messages)
      .where(and(eq(messages.apiKeyId, secondApiKeyId), eq(messages.idempotencyKey, scheduledKey)));
    expect(rows).toHaveLength(1);
    expect(rows[0].id).toBe(initialBody.id);
    expect(rows[0].scheduledAt?.toISOString() ?? null).toBe(offset > 60_000 ? scheduledAt.toISOString() : null);
    if (offset > 60_000) {
      expect(rows[0].nextAttemptAt.toISOString()).toBe(scheduledAt.toISOString());
    }
  }
});
