import { afterEach, beforeEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { installTestDatabase, type LocalDatabase } from "../src/db/local";
import { receivedEmails } from "../src/db/schema";
import {
  getReceivedEmail,
  receiveInboundEmail,
  type ReceivedEmailRecord,
} from "../src/lib/inbound";
import {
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
