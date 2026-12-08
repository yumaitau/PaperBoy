import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { installTestDatabase, type LocalDatabase } from "../src/db/local";
import * as schema from "../src/db/schema";
import { messageApiServices as services } from "../src/lib/message-api-services";
import { verifyShareToken } from "../src/lib/share-links";

let local: LocalDatabase;
const previousKey = process.env.PAPERBOY_SHARE_SIGNING_KEY;
const orgId = randomUUID();
const otherOrgId = randomUUID();
const userId = `environment-${randomUUID()}`;
const records = Object.fromEntries(
  ["live", "test", "foreign"].map((environment) => [environment, { id: randomUUID(), attachmentId: randomUUID() }]),
) as Record<"live" | "test" | "foreign", { id: string; attachmentId: string }>;
const query = { start_date: "2026-08-23T00:00:00Z", end_date: "2026-08-24T00:00:00Z", metrics: "sent", dimensions: "email" };

beforeAll(async () => {
  process.env.PAPERBOY_SHARE_SIGNING_KEY = Buffer.alloc(32, 7).toString("base64");
  local = installTestDatabase();
  const { db } = local;
  await db.insert(schema.orgs).values([{ id: orgId, name: "Environment test" }, { id: otherOrgId, name: "Other environment test" }]);
  await db.insert(schema.users).values({ id: userId, email: `${userId}@example.com`, name: "Environment tester" });
  await db.insert(schema.orgMembers).values({ orgId, userId, role: "admin" });
  for (const [environment, record] of Object.entries(records)) {
    const isTest = environment === "test";
    await db.insert(schema.messages).values({
      id: record.id,
      orgId: environment === "foreign" ? otherOrgId : orgId,
      environment: isTest ? "test" : "live",
      from: "sender@example.com", to: ["reader@example.com"],
      subject: environment, textBody: "fixture",
      deliveryMode: isTest ? "test-sink" : "live",
      outboundProvider: isTest ? "test-sink" : "smtp",
      status: "sent", sentAt: new Date("2026-08-23T12:00:00Z"),
      createdAt: new Date("2026-08-23T12:00:00Z"),
    });
    await db.insert(schema.messageAttachments).values({
      id: record.attachmentId, messageId: record.id, position: 0,
      filename: "report.txt", contentType: "text/plain", byteSize: 1,
      contentSha256: "0".repeat(64), storageKey: `environment-${randomUUID()}`,
    });
  }
});

afterAll(() => {
  local.close();
  if (previousKey === undefined) delete process.env.PAPERBOY_SHARE_SIGNING_KEY;
  else process.env.PAPERBOY_SHARE_SIGNING_KEY = previousKey;
});

for (const environment of ["live", "test"] as const) {
  describe(`${environment} key`, () => {
    const principal: any = {
      actorUserId: userId,
      apiKeyId: randomUUID(),
      environment,
      orgId,
      scopes: ["messages.read", "emails.share", "emails.metrics"],
    };
    const allowed = records[environment];
    const calls: Record<string, (row: { id: string; attachmentId: string }) => Promise<any>> = {
      detail: (row) => services.get(principal, row.id),
      events: (row) => services.listEvents(principal, row.id),
      attachments: (row) => services.listAttachments(principal, row.id),
      attachment: (row) => services.getAttachment(principal, row.id, row.attachmentId),
      download: (row) => services.attachmentDownloadUrl(principal, row.id, row.attachmentId, "https://paperboy.test"),
      share: (row) => services.share(principal, row.id, { origin: "https://paperboy.test" } as never),
    };
    for (const [name, call] of Object.entries(calls)) {
      test(`${name} allows its environment only`, async () => {
        const result = await call(allowed);
        if (name === "download" || name === "share") {
          const url = new URL(result.url);
          const token = name === "download" ? url.searchParams.get("token") : url.pathname.split("/").at(-1);
          expect((verifyShareToken({ token: token! }) as { messageId?: string } | null)?.messageId).toBe(allowed.id);
        }
        for (const row of [records[environment === "live" ? "test" : "live"], records.foreign]) {
          await expect(call(row)).rejects.toMatchObject({ code: "MESSAGE_NOT_FOUND" });
        }
      });
    }
    test("list and metrics exclude other environments", async () => {
      expect((await services.list(principal, {})).messages.map((row: { id: string }) => row.id)).toEqual([allowed.id]);
      const metrics = await services.metrics(principal, query);
      expect(metrics.data.map((row) => row.dimensions.email)).toEqual([allowed.id]);
      expect(metrics.totals.sent).toBe(1);
      const totals = await services.metrics(principal, { ...query, dimensions: "" });
      expect(totals.totals.sent).toBe(1);
    });
  });
}
