import { afterEach, beforeEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { installTestDatabase, type LocalDatabase } from "../src/db/local";
import { receivedEmails } from "../src/db/schema";
import {
  getReceivedEmail,
  listReceivedEmails,
  receiveInboundEmail,
  type ReceivedEmailRecord,
} from "../src/lib/inbound";
import {
  seedMember,
  seedOrg,
  seedVerifiedDomain,
  withLiveSmtpProvider,
} from "./helpers/d1-seed";

let local: LocalDatabase;
let restoreSmtp: () => void;
beforeEach(() => {
  local = installTestDatabase();
  restoreSmtp = withLiveSmtpProvider();
});
afterEach(() => {
  restoreSmtp();
  local.close();
});

test("received email deduplication and retrieval stay inside each environment", async () => {
  const { db } = local;
  const orgId = await seedOrg(db, "Inbound environment regression");
  const name = `${orgId}.example.net`;
  await seedVerifiedDomain(db, orgId, name);
  const receive = async (
    environment: "live" | "test",
    payload: Record<string, unknown>,
  ) =>
    (await receiveInboundEmail({
      payload,
      principal: { environment, orgId },
    })) as ReceivedEmailRecord;

  for (const withId of [true, false]) {
    const payload = {
      from: "sender@example.org",
      subject: `Isolation ${withId}`,
      text: "same content",
      to: [`reader@${name}`],
      ...(withId ? { message_id: `<${crypto.randomUUID()}@example.org>` } : {}),
    };
    const testEmail = await receive("test", payload);
    const liveEmail = await receive("live", payload);
    expect(liveEmail.id).not.toBe(testEmail.id);
    expect(liveEmail.environment).toBe("live");
    expect(liveEmail.replayed).toBe(false);
    for (const [environment, stored] of [
      ["test", testEmail],
      ["live", liveEmail],
    ] as const) {
      const replays = await Promise.all([
        receive(environment, payload),
        receive(environment, payload),
      ]);
      expect(
        replays.every((replay) => replay.id === stored.id && replay.replayed),
      ).toBe(true);
      if (withId) {
        const changed = await receive(environment, {
          ...payload,
          text: "different hash, same message id",
        });
        expect(changed.id).toBe(stored.id);
        expect(changed.replayed).toBe(true);
      }
      expect(
        (
          await getReceivedEmail({
            environment,
            orgId,
            receivedEmailId: stored.id,
          })
        ).id,
      ).toBe(stored.id);
      await expect(
        getReceivedEmail({
          environment: environment === "live" ? "test" : "live",
          orgId,
          receivedEmailId: stored.id,
        }),
      ).rejects.toMatchObject({ code: "MESSAGE_NOT_FOUND" });
    }
  }
  expect(
    await db
      .select()
      .from(receivedEmails)
      .where(eq(receivedEmails.orgId, orgId)),
  ).toHaveLength(4);
});

test("received mail is listed newest first, a page at a time, for one environment", async () => {
  const { db } = local;
  const [orgId, otherOrgId] = [await seedOrg(db), await seedOrg(db)];
  const actorUserId = await seedMember(db, [orgId]);
  const outsiderId = await seedMember(db, [otherOrgId]);
  const add = (index: number, owner = orgId, environment = "live") => ({
    contentSha256: String(index).padStart(64, "0"),
    // Three arrive in each second.
    createdAt: new Date(Date.UTC(2026, 0, 1) + Math.floor(index / 3) * 1_000),
    environment,
    from: "Customer <customer@example.net>",
    id: crypto.randomUUID(),
    orgId: owner,
    subject: `Message ${index}`,
    textBody: "Private body",
    to: ["help@example.org"],
  });
  const mine = Array.from({ length: 25 }, (_, index) => add(index));
  for (let at = 0; at < mine.length; at += 5) {
    await db.insert(receivedEmails).values(mine.slice(at, at + 5));
  }
  await db.insert(receivedEmails).values([add(90, orgId, "test"), add(91, otherOrgId)]);

  const live = { actorUserId, environment: "live" as const, orgId };
  const seen: Awaited<ReturnType<typeof listReceivedEmails>> = [];
  for (;;) {
    const page = await listReceivedEmails({ ...live, after: seen.at(-1)?.id, limit: 4 });
    seen.push(...page);
    if (page.length < 4) break;
  }
  const newestFirst = [...mine].sort(
    (a, b) => b.createdAt.getTime() - a.createdAt.getTime() || (a.id < b.id ? 1 : -1),
  );
  expect(seen.map((email) => email.id)).toEqual(newestFirst.map((email) => email.id));
  expect(JSON.stringify(seen)).not.toContain("Private body");
  expect(await listReceivedEmails(live)).toHaveLength(20);
  expect(await listReceivedEmails({ ...live, environment: "test" })).toHaveLength(1);

  const badCursor = { code: "VALIDATION_ERROR", issues: [{ field: "after" }] };
  await expect(
    listReceivedEmails({ ...live, after: seen[0].id, environment: "test" }),
  ).rejects.toMatchObject(badCursor);
  await expect(
    listReceivedEmails({ ...live, actorUserId: outsiderId, after: seen[0].id, orgId: otherOrgId }),
  ).rejects.toMatchObject(badCursor);
  await expect(listReceivedEmails({ ...live, actorUserId: outsiderId })).rejects.toThrow();
  await expect(listReceivedEmails({ ...live, limit: 101 })).rejects.toMatchObject({
    issues: [{ field: "limit" }],
  });
});
