import "./support/d1-test-env";
import { afterEach, beforeEach, expect, setSystemTime, spyOn, test } from "bun:test";
import { eq } from "drizzle-orm";
import { installTestDatabase, type LocalDatabase } from "../src/db/local";
import { messages } from "../src/db/schema";
import { getMessageDetail } from "../src/lib/message-events";
import { retryEmail } from "../src/lib/message-lifecycle";
import { clearExpiredEmailContent } from "../src/lib/retention";
import { seedMember, seedOrg } from "./helpers/d1-seed";

const now = new Date("2030-06-01T00:00:00Z");
const daysAgo = (days: number) => new Date(now.getTime() - days * 86_400_000);
let local: LocalDatabase;
let orgId: string;
let actorUserId: string;

beforeEach(async () => {
  local = installTestDatabase();
  orgId = await seedOrg(local.db);
  actorUserId = await seedMember(local.db, [orgId], undefined, "owner");
});
afterEach(() => {
  setSystemTime();
  local.close();
});

type Status = "cancelled" | "failed" | "queued" | "sent";

function email(status: Status, days: number, values = {}): typeof messages.$inferInsert {
  const at = daysAgo(days);
  return {
    createdAt: at,
    deliveryMode: "test-sink",
    environment: "test",
    from: "a@example.org",
    html: "<p>Hello</p>",
    id: crypto.randomUUID(),
    orgId,
    outboundProvider: "test-sink",
    status,
    subject: `${status} ${days}`,
    textBody: "Hello",
    to: ["r@example.net"],
    updatedAt: at,
    ...(status === "cancelled" ? { cancelledAt: at } : {}),
    ...(status === "failed" ? { failedAt: at, failureReason: "Down." } : {}),
    ...(status === "sent" ? { sentAt: at } : {}),
    ...values,
  };
}

const run = (value: string | undefined, at = now) =>
  clearExpiredEmailContent({
    environment: { PAPERBOY_EMAIL_CONTENT_RETENTION_DAYS: value },
    now: at,
  });
const withBodies = async () =>
  (await local.db.select().from(messages))
    .filter(({ html, textBody }) => html || textBody)
    .map(({ subject }) => subject)
    .sort();

test("bodies are kept unless a valid retention is set", async () => {
  await local.db.insert(messages).values(email("sent", 5_000));
  const logged = spyOn(console, "error").mockImplementation(() => undefined);
  try {
    for (const value of [undefined, "", "0", "-1", "30 days", "1.5"]) expect(await run(value)).toBe(0);
    expect(logged).toHaveBeenCalledTimes(4);
  } finally {
    logged.mockRestore();
  }
  expect(await withBodies()).toEqual(["sent 5000"]);
});

test("only the bodies of old, finished emails go, and nothing else about them", async () => {
  const old = email("sent", 31);
  const failed = email("failed", 90);
  const textOnly = email("sent", 60, { html: null });
  for (const row of [old, failed, textOnly, email("cancelled", 40), email("queued", 90), email("sent", 29)]) {
    await local.db.insert(messages).values(row);
  }
  const read = async (id: string) =>
    (await local.db.select().from(messages).where(eq(messages.id, id)))[0]!;
  const before = await read(old.id!);

  expect(await run("30")).toBe(3);
  expect(await withBodies()).toEqual(["failed 90", "queued 90", "sent 29"]);
  expect(await read(old.id!)).toEqual({ ...before, html: null, textBody: "" });

  const actor = { actorUserId, environment: "test" as const, orgId };
  expect(await getMessageDetail({ ...actor, messageId: old.id! })).toMatchObject({
    html: null,
    subject: "sent 31",
    text: "",
  });
  await retryEmail({ messageId: failed.id!, now, principal: actor });
  expect((await read(failed.id!)).html).toBe("<p>Hello</p>");
});

test("it catches up in batches, continues where it stopped, and rereads nothing", async () => {
  // Many share an instant, as the emails of a broadcast do.
  await local.seed
    .insert(messages)
    .values(Array.from({ length: 1_203 }, (_, index) => email("sent", 100 - Math.floor(index / 700))));
  const reads: string[] = [];
  const query = local.sqlite.query.bind(local.sqlite);
  local.sqlite.query = ((source: string) => {
    if (/^select .* from "messages"/.test(source)) reads.push(source);
    return query(source);
  }) as typeof local.sqlite.query;

  expect([await run("30"), await run("30"), await run("30"), await run("30")]).toEqual([500, 500, 203, 0]);
  local.sqlite.query = query as typeof local.sqlite.query;
  expect(await withBodies()).toEqual([]);
  const plans = [...new Set(reads)].map((source) =>
    (query(`explain query plan ${source}`).all() as { detail: string }[]).map(({ detail }) => detail).join("; "),
  );
  // The first run has no position to start from, so there are two queries.
  expect(plans).toHaveLength(2);
  for (const plan of plans) expect(plan).toMatch(/^SEARCH messages USING (COVERING )?INDEX messages_created_at_idx/);

  // Later emails come of age, and a shorter retention reaches further.
  await local.db.insert(messages).values(email("sent", 20));
  expect(await run("30")).toBe(0);
  expect(await run("30", new Date(now.getTime() + 11 * 86_400_000))).toBe(1);
  await local.db.insert(messages).values(email("sent", 10));
  expect(await run("9")).toBe(1);
});

test("an email that finished long after it was written loses its body as well, in time", async () => {
  await local.db.insert(messages).values([email("sent", 100), email("queued", 90), email("failed", 80)]);
  // The per-minute cron, but hourly.
  const pass = async (days: number) => {
    for (let hour = 0; hour < days * 24; hour += 1) {
      const at = new Date(Date.now() + 3_600_000);
      setSystemTime(at);
      await run("30", at);
    }
  };
  setSystemTime(now);
  await pass(1);
  expect(await withBodies()).toEqual(["failed 80", "queued 90"]);
  // One is sent when it was due, the other once more by hand.
  await local.db.update(messages).set({ failedAt: null, sentAt: new Date(), status: "sent" });
  await pass(29);
  expect(await withBodies()).toEqual(["failed 80", "queued 90"]);
  await pass(9);
  expect(await withBodies()).toEqual([]);
});
