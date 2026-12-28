import { afterEach, beforeEach, expect, test } from "bun:test";
import type { LocalDatabase } from "../src/db/local";
import { createAudience, createContact, listContactPage } from "../src/lib/audiences";
import { createSuppression, listSuppressions } from "../src/lib/suppressions";
import { installD1TestDatabase, seedOrgUsers } from "./d1-test-helpers";

let local: LocalDatabase;
const actor = { actorUserId: "", orgId: "" };

beforeEach(async () => {
  local = installD1TestDatabase();
  Object.assign(actor, { actorUserId: crypto.randomUUID(), orgId: crypto.randomUUID() });
  await seedOrgUsers(local, {
    members: [{ orgId: actor.orgId, role: "admin", userId: actor.actorUserId }],
    orgs: [actor.orgId],
  });
});
afterEach(() => local.close());

test("an address on an international domain is found as people write it", async () => {
  // It is kept as info@xn--mller-kva.de, whichever way it came in.
  for (const email of ["info@müller.de", "sales@example.com"]) {
    await createSuppression({ ...actor, payload: { email, reason: "manual" } });
  }
  const found = async (query: string) =>
    (await listSuppressions({ ...actor, filter: { query } })).map(({ email }) => email);
  for (const query of ["müller.de", "MÜLLER.DE", "info@müller.de", "@müller", "müller", "xn--mller-kva.de"]) {
    expect(await found(query), query).toEqual(["info@xn--mller-kva.de"]);
  }
  expect(await found("möller.de")).toEqual([]);
  expect(await found("EXAMPLE.com")).toEqual(["sales@example.com"]);
});

test("names are found whatever case their letters are typed in", async () => {
  const { id: audienceId } = await createAudience({ ...actor, payload: { name: "Readers" } });
  for (const [index, name] of ["Jürgen Özil", "ÉLODIE", "Ann Lee", "Жанна"].entries()) {
    await createContact({ ...actor, audienceId, payload: { email: `r${index}@example.net`, name } });
  }
  const found = async (query: string) =>
    (await listContactPage({ ...actor, audienceId, page: 1, search: query })).contacts.map(({ name }) => name);
  for (const query of ["özil", "ÖZIL", "jürgen özil", "Özil"]) expect(await found(query), query).toEqual(["Jürgen Özil"]);
  for (const query of ["élodie", "Élodie"]) expect(await found(query), query).toEqual(["ÉLODIE"]);
  expect(await found("жанна")).toEqual(["Жанна"]);
  expect(await found("ann lee")).toEqual(["Ann Lee"]);
  expect(await found("ozil")).toEqual([]);
});
