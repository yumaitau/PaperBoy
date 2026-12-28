import { afterEach, beforeEach, expect, test } from "bun:test";
import type { LocalDatabase } from "../src/db/local";
import { messages } from "../src/db/schema";
import { createAudience, createContact, listContactPage } from "../src/lib/audiences";
import { getMessageDeliveryOverview } from "../src/lib/message-statuses";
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
  // The last one is on mülüler.de, whose ASCII form only begins the same.
  for (const email of ["info@müller.de", "sales@example.com", "info@xn--mller-kvab.de"]) {
    await createSuppression({ ...actor, payload: { email, reason: "manual" } });
  }
  const found = async (query: string) =>
    (await listSuppressions({ ...actor, filter: { query } })).map(({ email }) => email);
  for (const query of ["müller.de", "MÜLLER.DE", "info@müller.de", "@müller", "müller", "müller.d", "xn--mller-kva.de"]) {
    expect(await found(query), query).toEqual(["info@xn--mller-kva.de"]);
  }
  for (const query of ["möller.de", "müller.de/absent", "müller.de?"]) expect(await found(query), query).toEqual([]);
  expect(await found("EXAMPLE.com")).toEqual(["sales@example.com"]);
});

test("names are found whatever case their letters are typed in", async () => {
  const { id: audienceId } = await createAudience({ ...actor, payload: { name: "Readers" } });
  for (const [index, name] of ["Jürgen Özil", "ÉLODIE", "Ann Lee", "Жанна", "O'Neß"].entries()) {
    await createContact({ ...actor, audienceId, payload: { email: `r${index}@example.net`, name } });
  }
  const found = async (query: string) =>
    (await listContactPage({ ...actor, audienceId, page: 1, search: query })).contacts.map(({ name }) => name);
  for (const query of ["özil", "ÖZIL", "jürgen özil", "Özil", "ürgen özil", "ÜRGEN ö"]) expect(await found(query), query).toEqual(["Jürgen Özil"]);
  for (const query of ["élodie", "Élodie"]) expect(await found(query), query).toEqual(["ÉLODIE"]);
  for (const query of ["жанна", "АНН"]) expect(await found(query), query).toEqual(["Жанна"]);
  for (const query of ["o'neß", "'"]) expect(await found(query), query).toEqual(["O'Neß"]);
  // More different letters than any alphabet has.
  expect(await found(Array.from({ length: 200 }, (_, n) => String.fromCodePoint(0x400 + n)).join(""))).toEqual([]);
  expect(await found("ann lee")).toEqual(["Ann Lee"]);
  expect(await found("ozil")).toEqual([]);
});

test("a search looks at the tags of an email, not at how they are kept", async () => {
  const send = async (subject: string, tags: { name: string; value: string }[]) =>
    local.db.insert(messages).values({
      environment: "live",
      from: "news@example.com",
      orgId: actor.orgId,
      subject,
      tags,
      textBody: "Hi",
      to: ["ann@example.net"],
    });
  await send("Tagged", [{ name: "campaign", value: "spring_sale" }, { name: "team", value: "north" }]);
  await send("Good value", []);
  const found = async (query: string) =>
    (await getMessageDeliveryOverview({ ...actor, query })).messages.map(({ subject }) => subject);
  expect(await found("value")).toEqual(["Good value"]);
  for (const query of ["name", "},{", '":"']) expect(await found(query), query).toEqual([]);
  for (const query of ["Spring_Sale", "campaign", "nort"]) expect(await found(query), query).toEqual(["Tagged"]);
});
