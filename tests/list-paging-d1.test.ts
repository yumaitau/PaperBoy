import { afterEach, beforeEach, expect, test } from "bun:test";
import type { LocalDatabase } from "../src/db/local";
import {
  audiences,
  contacts,
  contactSegments,
  emailSuppressions,
  segments,
} from "../src/db/schema";
import { listContacts } from "../src/lib/audiences";
import { listTopLevelContacts } from "../src/lib/segments";
import { listSuppressions } from "../src/lib/suppressions";
import { installD1TestDatabase, seedOrgUsers } from "./d1-test-helpers";

const orgId = crypto.randomUUID();
const otherOrgId = crypto.randomUUID();
const actorUserId = crypto.randomUUID();
const outsiderId = crypto.randomUUID();
const audienceId = crypto.randomUUID();
const segmentId = crypto.randomUUID();
const context = { actorUserId, orgId };
let local: LocalDatabase;

/** Every row, a page at a time, as a client following `after` would read them. */
async function pages<Row extends { id: string }>(
  limit: number,
  read: (after: string | undefined) => Promise<Row[]>,
): Promise<Row[]> {
  const rows: Row[] = [];
  for (;;) {
    const page = await read(rows.at(-1)?.id);
    expect(page.length).toBeLessThanOrEqual(limit);
    rows.push(...page);
    if (page.length < limit) return rows;
  }
}

beforeEach(async () => {
  local = installD1TestDatabase();
  await seedOrgUsers(local, {
    members: [
      { orgId, role: "admin", userId: actorUserId },
      { orgId: otherOrgId, role: "admin", userId: outsiderId },
    ],
    orgs: [orgId, otherOrgId],
  });
  await local.db.insert(audiences).values({ id: audienceId, name: "Readers", orgId });
  await local.db.insert(segments).values({ id: segmentId, name: "Trial", orgId });
  // 130 people are in the organisation's own list and in the audience, so every
  // address appears twice and only the ID tells the two apart.
  const people = Array.from({ length: 130 }, (_, index) => `r${index}@example.net`);
  for (const owner of [null, audienceId]) {
    const rows = people.map((email) => ({
      audienceId: owner,
      email,
      id: crypto.randomUUID(),
      orgId,
    }));
    for (let at = 0; at < rows.length; at += 10) {
      await local.db.insert(contacts).values(rows.slice(at, at + 10));
      if (owner) continue;
      await local.db
        .insert(contactSegments)
        .values(rows.slice(at, at + 10).map(({ id }) => ({ contactId: id, orgId, segmentId })));
    }
  }
  for (let at = 0; at < people.length; at += 10) {
    await local.db.insert(emailSuppressions).values(
      people.slice(at, at + 10).map((email, index) => ({
        email,
        orgId,
        reason: "manual" as const,
        // Several changed in the same instant.
        updatedAt: new Date(1_000 * ((at + index) % 7)),
      })),
    );
  }
});
afterEach(() => local.close());

test("organisation contacts can be read past the first hundred", async () => {
  const all = await pages(100, (after) => listTopLevelContacts({ ...context, after }));
  expect(new Set(all.map((contact) => contact.id)).size).toBe(260);
  const keys = all.map((contact) => `${contact.email} ${contact.id}`);
  expect(keys).toEqual([...keys].sort());
  const segment = await pages(7, (after) =>
    listTopLevelContacts({ ...context, after, limit: 7, segmentId }),
  );
  expect(new Set(segment.map((contact) => contact.email)).size).toBe(130);
});

test("an audience is read whole, or in pages when asked", async () => {
  const whole = await listContacts({ ...context, audienceId });
  expect(whole).toHaveLength(130);
  const paged = await pages(40, (after) =>
    listContacts({ ...context, after, audienceId, limit: 40 }),
  );
  expect(paged).toEqual(whole);
});

test("suppressions can be read past the limit, even those changed together", async () => {
  const whole = await listSuppressions({ ...context, filter: { limit: 500 } });
  expect(whole).toHaveLength(130);
  for (const limit of [1, 9, 100]) {
    expect(
      await pages(limit, (after) => listSuppressions({ ...context, filter: { after, limit } })),
    ).toEqual(whole);
  }
});

test("a cursor that is not in the list is an error, and never reveals another organisation", async () => {
  const [{ id: contactId }] = await listContacts({ ...context, audienceId, limit: 1 });
  const [{ id: suppressionId }] = await listSuppressions({ ...context, filter: { limit: 1 } });
  const wrong = { code: "VALIDATION_ERROR", issues: [{ field: "after" }] };
  for (const after of ["nope", crypto.randomUUID()]) {
    await expect(listTopLevelContacts({ ...context, after })).rejects.toMatchObject(wrong);
    await expect(listContacts({ ...context, after, audienceId })).rejects.toMatchObject(wrong);
    await expect(listSuppressions({ ...context, filter: { after } })).rejects.toMatchObject(wrong);
  }
  const outsider = { actorUserId: outsiderId, orgId: otherOrgId };
  await expect(listTopLevelContacts({ ...outsider, after: contactId })).rejects.toMatchObject(wrong);
  await expect(
    listSuppressions({ ...outsider, filter: { after: suppressionId } }),
  ).rejects.toMatchObject(wrong);
  await expect(
    listTopLevelContacts({ actorUserId: outsiderId, after: contactId, orgId }),
  ).rejects.toMatchObject({ code: "MEMBERSHIP_REQUIRED" });

  for (const limit of [0, 501, Number.NaN]) {
    await expect(listContacts({ ...context, audienceId, limit })).rejects.toMatchObject({
      code: "VALIDATION_ERROR",
      issues: [{ field: "limit" }],
    });
  }
});
