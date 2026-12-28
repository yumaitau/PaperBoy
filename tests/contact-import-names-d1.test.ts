import { afterEach, beforeEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import type { LocalDatabase } from "../src/db/local";
import { contacts } from "../src/db/schema";
import { createContactImport } from "../src/lib/segments";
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

test("contact imports preserve unmapped names and apply explicitly mapped values", async () => {
  const contactId = crypto.randomUUID();
  await local.db.insert(contacts).values({
    email: "ada@example.net",
    firstName: "Ada",
    id: contactId,
    lastName: "Lovelace",
    orgId,
  });
  const readNames = async () =>
    (
      await local.db
        .select({ first: contacts.firstName, last: contacts.lastName })
        .from(contacts)
        .where(eq(contacts.id, contactId))
    )[0];
  await createContactImport({
    actorUserId,
    orgId,
    payload: { column_map: { email: "email" }, csv: "email\nada@example.net\n", on_conflict: "upsert" },
  });
  expect(await readNames()).toEqual({ first: "Ada", last: "Lovelace" });
  await createContactImport({
    actorUserId,
    orgId,
    payload: {
      column_map: { email: "email", first_name: "given" },
      csv: "email,given\nada@example.net,Augusta\n",
      on_conflict: "upsert",
    },
  });
  expect(await readNames()).toEqual({ first: "Augusta", last: "Lovelace" });
  await createContactImport({
    actorUserId,
    orgId,
    payload: {
      column_map: { email: "email", last_name: "surname" },
      csv: "email,surname\nada@example.net,\n",
      on_conflict: "upsert",
    },
  });
  expect(await readNames()).toEqual({ first: "Augusta", last: null });
});

test("a second, shorter row for the same person keeps the names of the first", async () => {
  const csv = [
    "email,first_name,last_name",
    "ada@example.net,Ada,Lovelace",
    "ada@example.net",
    "bob@example.net,Bob,Smith",
    "bob@example.net,Robert",
    "cat@example.net,Cat,Jones",
    "cat@example.net,,",
  ].join("\n");
  await createContactImport({ actorUserId, orgId, payload: { csv } });
  const rows = await local.db
    .select({ first: contacts.firstName, last: contacts.lastName })
    .from(contacts)
    .orderBy(contacts.email);
  expect(rows).toEqual([
    { first: "Ada", last: "Lovelace" },
    { first: "Robert", last: "Smith" },
    // Blank cells clear a name.
    { first: null, last: null },
  ]);
});
