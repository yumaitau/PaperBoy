import { afterEach, beforeEach, expect, test } from "bun:test";
import { and, eq } from "drizzle-orm";
import type { LocalDatabase } from "../src/db/local";
import { contactImports, contactSegments, contactTopics, contacts } from "../src/db/schema";
import {
  createContactImport,
  createSegment,
  createTopic,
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

test("contact imports infer canonical CSV headers when optional mapping is omitted", async () => {
  const minimal = await createContactImport({
    actorUserId,
    orgId,
    payload: { csv: "email\nada@example.net\n" },
  });
  expect(minimal.status).toBe("completed");
  expect(minimal.createdRows).toBe(1);
  await createContactImport({
    actorUserId,
    orgId,
    payload: {
      csv: " Email ,First_Name,last_name\nada@example.net,Ada,Lovelace\n",
      on_conflict: "upsert",
    },
  });
  const [contact] = await local.db
    .select()
    .from(contacts)
    .where(and(eq(contacts.orgId, orgId), eq(contacts.email, "ada@example.net")));
  expect(contact!.firstName).toBe("Ada");
  expect(contact!.lastName).toBe("Lovelace");
  await createContactImport({
    actorUserId,
    orgId,
    payload: { csv: "email\nada@example.net\n", on_conflict: "upsert" },
  });
  const [preserved] = await local.db.select().from(contacts).where(eq(contacts.id, contact!.id));
  expect(preserved!.firstName).toBe("Ada");
  expect(preserved!.lastName).toBe("Lovelace");
  const explicit = await createContactImport({
    actorUserId,
    orgId,
    payload: { column_map: { email: "Address" }, csv: "Address\ngrace@example.net\n" },
  });
  expect(explicit.createdRows).toBe(1);
  await expect(
    createContactImport({ actorUserId, orgId, payload: { csv: "name\nAda\n" } }),
  ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
});

test("large imports count rows exactly and link segments and topics in one batch", async () => {
  const segment = await createSegment({ actorUserId, orgId, payload: { name: "Imported" } });
  const topic = await createTopic({
    actorUserId,
    orgId,
    payload: { default_subscription: "opt_in", name: "News" },
  });
  const rows = Array.from({ length: 450 }, (_, i) => `r${i}@bulk.example,First ${i}`);
  const first = await createContactImport({
    actorUserId,
    orgId,
    payload: {
      csv: `email,first_name\n${rows.join("\n")}\nr0@bulk.example,Dup\n`,
      segments: [{ id: segment.id }],
      topics: [{ id: topic.id, subscription: "opt_out" }],
    },
  });
  expect(first).toMatchObject({ createdRows: 450, skippedRows: 0, totalRows: 450, updatedRows: 0 });
  expect(await local.db.select().from(contactSegments)).toHaveLength(450);
  const links = await local.db.select().from(contactTopics);
  expect(links).toHaveLength(450);
  expect(links.every((link) => link.subscription === "opt_out")).toBe(true);

  const skipped = await createContactImport({
    actorUserId,
    orgId,
    payload: { csv: `email\n${rows.slice(0, 100).map((row) => row.split(",")[0]).join("\n")}\nnew@bulk.example\n` },
  });
  expect(skipped).toMatchObject({ createdRows: 1, skippedRows: 100, updatedRows: 0 });
  const upserted = await createContactImport({
    actorUserId,
    orgId,
    payload: { csv: "email,last_name\nR1@BULK.example,Upper\n", on_conflict: "upsert" },
  });
  expect(upserted).toMatchObject({ createdRows: 0, updatedRows: 1 });

  // A missing segment fails the import without writing any contact.
  const before = (await local.db.select().from(contacts)).length;
  await expect(
    createContactImport({
      actorUserId,
      orgId,
      payload: { csv: "email\nlate@bulk.example\n", segments: [{ id: crypto.randomUUID() }] },
    }),
  ).rejects.toMatchObject({ code: "SEGMENT_NOT_FOUND" });
  expect(await local.db.select().from(contacts)).toHaveLength(before);
  const failed = await local.db
    .select()
    .from(contactImports)
    .where(eq(contactImports.status, "failed"));
  expect(failed).toHaveLength(1);
});
