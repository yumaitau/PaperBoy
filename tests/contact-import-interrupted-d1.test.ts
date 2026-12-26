import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { eq } from "drizzle-orm";
import { setDatabase, type Database } from "../src/db";
import type { LocalDatabase } from "../src/db/local";
import { contactImports, contacts } from "../src/db/schema";
import {
  createContactImport,
  getContactImport,
  listContactImports,
} from "../src/lib/segments";
import { installD1TestDatabase, seedOrgUsers } from "./d1-test-helpers";

let local: LocalDatabase;
let orgId: string;
let actorUserId: string;

beforeEach(async () => {
  local = installD1TestDatabase();
  orgId = crypto.randomUUID();
  actorUserId = crypto.randomUUID();
  await seedOrgUsers(local, {
    members: [{ orgId, role: "admin", userId: actorUserId }],
    orgs: [orgId],
  });
});
afterEach(() => local.close());

test("an import whose answer was lost keeps the result that was saved", async () => {
  let batches = 0;
  setDatabase(
    new Proxy(local.db, {
      get(target, property, receiver) {
        if (property === "batch") {
          return async (statements: Parameters<Database["batch"]>[0]) => {
            const result = await target.batch(statements);
            batches += 1;
            // Started, then read; the third batch saves the contacts.
            if (batches === 3) throw new Error("Network connection lost.");
            return result;
          };
        }
        const value = Reflect.get(target, property, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as Database,
  );
  await expect(
    createContactImport({ actorUserId, orgId, payload: { csv: "email\nada@example.net\n" } }),
  ).rejects.toThrow("Network connection lost.");
  setDatabase(local.db);

  expect(batches).toBe(3);
  expect(await local.db.select().from(contacts)).toHaveLength(1);
  expect(await listContactImports({ actorUserId, orgId })).toMatchObject([
    { createdRows: 1, error: null, status: "completed" },
  ]);
});

test("an import cut off part-way is reported as failed, not as running forever", async () => {
  const startedAt = new Date("2026-12-26T01:00:00Z");
  const [{ id: importId }] = await local.db
    .insert(contactImports)
    .values({ createdAt: startedAt, orgId, status: "in_progress", updatedAt: startedAt })
    .returning();
  const read = () => getContactImport({ actorUserId, importId, orgId });

  const clock = spyOn(Date, "now").mockReturnValue(startedAt.getTime() + 60_000);
  try {
    expect(await read()).toMatchObject({ error: null, status: "in_progress" });
    clock.mockReturnValue(startedAt.getTime() + 60 * 60_000);
    expect(await read()).toMatchObject({
      error: expect.stringContaining("changed no contacts"),
      status: "failed",
    });
  } finally {
    clock.mockRestore();
  }
  // Reading changes nothing.
  const [stored] = await local.db
    .select()
    .from(contactImports)
    .where(eq(contactImports.id, importId));
  expect(stored).toMatchObject({ error: null, status: "in_progress" });
});
