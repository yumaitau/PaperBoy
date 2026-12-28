import "./support/d1-test-env";
import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import type { LocalDatabase } from "../src/db/local";
import { sessions, verifications } from "../src/db/schema";
import { reconcile } from "../worker/jobs";
import { installD1TestDatabase } from "./d1-test-helpers";
import { seedMember, seedOrg } from "./helpers/d1-seed";

let local: LocalDatabase;
beforeEach(() => {
  local = installD1TestDatabase();
});
afterEach(() => {
  setSystemTime();
  local.close();
});

test("sessions and challenges that have run out are removed within the hour, and no others", async () => {
  const { db } = local;
  const userId = await seedMember(db, [await seedOrg(db)]);
  const ends = { past: new Date("2030-01-01T08:59:00Z"), "still good": new Date("2030-01-01T09:01:00Z") };
  for (const [name, expiresAt] of Object.entries(ends)) {
    await db
      .insert(sessions)
      .values({ expiresAt, id: name, ipAddress: "192.0.2.1", token: name, userAgent: "Browser", userId });
    await db.insert(verifications).values({ expiresAt, id: name, identifier: name, value: "challenge" });
  }
  const left = async () => [
    (await db.select().from(sessions)).map(({ id }) => id),
    (await db.select().from(verifications)).map(({ id }) => id),
  ];

  // Once an hour is enough, as every row has to be looked at.
  setSystemTime(new Date("2030-01-01T08:59:30Z"));
  await reconcile();
  expect((await left()).flat()).toHaveLength(4);

  setSystemTime(new Date("2030-01-01T09:00:30Z"));
  await reconcile();
  expect(await left()).toEqual([["still good"], ["still good"]]);
});
