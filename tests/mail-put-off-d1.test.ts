/** Mail from outside while PaperBoy cannot store it: nothing lost, nothing twice, and somebody is told. */
import { afterEach, beforeEach, expect, setSystemTime, spyOn, test } from "bun:test";
import { createDatabase, setDatabase } from "../src/db";
import type { LocalDatabase } from "../src/db/local";
import { receivedEmails, webhookDeliveries, webhookEndpoints } from "../src/db/schema";
import { attachmentStore, AttachmentStorageError } from "../src/lib/attachment-storage";
import { healthProblems } from "../src/lib/health";
import { touchJobHeartbeat } from "../src/lib/job-heartbeat";
import { setJobQueueProducer } from "../src/lib/job-queue";
import { handleInboundEmail } from "../worker/inbound-email";
import { installD1TestDatabase } from "./d1-test-helpers";
import { seedOrg, seedVerifiedDomain, withLiveSmtpProvider } from "./helpers/d1-seed";
import { faultyBinding } from "./support/faulty-d1";

const START = Date.parse("2026-12-01T00:00:00Z");
let local: LocalDatabase;
let restoreSmtp: () => void;
beforeEach(async () => {
  setSystemTime(new Date(START));
  local = installD1TestDatabase();
  restoreSmtp = withLiveSmtpProvider();
  setJobQueueProducer({ send: async () => {} });
  spyOn(console, "log").mockImplementation(() => {});
  const orgId = await seedOrg(local.db);
  await seedVerifiedDomain(local.db, orgId, "shop.example.com");
  await local.db.insert(webhookEndpoints).values({
    encryptedSecret: "s".repeat(80),
    orgId,
    url: "https://hooks.example.com/mail",
  });
});
afterEach(() => {
  setJobQueueProducer(null);
  restoreSmtp();
  setSystemTime();
  local.close();
});

/** One try of the sender's server. False means that it is to try again. */
async function arrives(name: string, withFile = false): Promise<boolean> {
  const lines = ["From: ann@example.net", "To: help@shop.example.com", `Subject: ${name}`, `Message-ID: <${name}@example.net>`];
  lines.push(
    ...(withFile
      ? ['Content-Type: multipart/mixed; boundary="b"', "", "--b", "", "Hello", "--b", 'Content-Disposition: attachment; filename="a.txt"', "", "File", "--b--", ""]
      : ["", "Hello"]),
  );
  const bytes = new TextEncoder().encode(lines.join("\r\n"));
  const message = {
    raw: new Response(bytes).body!,
    rawSize: bytes.byteLength,
    setReject: (reason: string) => expect.unreachable(`Given back for good: ${reason}`),
    to: "help@shop.example.com",
  };
  return handleInboundEmail(message).then(() => true, () => false);
}
async function told(minutes: number) {
  setSystemTime(new Date(START + minutes * 60_000));
  await touchJobHeartbeat({ workerId: "cf-cron" });
  return healthProblems();
}
const stored = async () => (await local.db.select().from(receivedEmails)).map(({ subject }) => subject).toSorted();

test("mail that a missing migration puts off is reported, and stored once when it comes again", async () => {
  local.sqlite.exec("alter table received_emails drop column reply_to");
  expect(await arrives("order")).toBe(false);
  // Its server tries again in a few minutes, and most faults have passed by then.
  expect(await told(14)).toEqual([]);
  expect(await arrives("order")).toBe(false);
  expect(await told(16)).toEqual([]);
  expect(await arrives("order")).toBe(false);
  expect(await told(16)).toEqual(["received_mail"]);
  expect(await told(20 * 60)).toEqual(["received_mail"]);

  local.sqlite.exec("alter table received_emails add reply_to text default '[]' not null");
  expect(await arrives("order")).toBe(true);
  expect(await told(20 * 60 + 1)).toEqual([]);
  expect(await arrives("order")).toBe(true);
  expect(await stored()).toEqual(["order"]);
});

test("a fault that passed long ago does not make the next one an alarm at once", async () => {
  local.sqlite.exec("alter table received_emails drop column reply_to");
  expect(await arrives("order")).toBe(false);
  await told(25 * 60);
  expect(await arrives("other")).toBe(false);
  expect(await told(25 * 60 + 16)).toEqual([]);
  // Nor does one that nobody has met again, as when a spammer does not come back.
  expect(await told(48 * 60)).toEqual([]);
});

test("mail with files is reported while only their storage is down", async () => {
  const works = { ...attachmentStore };
  const files = new Map<string, Buffer>();
  attachmentStore.delete = async () => {};
  attachmentStore.put = async () => {
    throw new AttachmentStorageError("WRITE_FAILED");
  };
  try {
    expect(await arrives("invoice", true)).toBe(false);
    expect(await arrives("plain 1")).toBe(true);
    await told(20);
    expect(await arrives("invoice", true)).toBe(false);
    expect(await arrives("plain 2")).toBe(true);
    expect(await told(21)).toEqual(["received_mail"]);
    attachmentStore.put = async ({ content, storageKey }) => void files.set(storageKey, content);
    expect(await arrives("invoice", true)).toBe(true);
    expect(await told(22)).toEqual([]);
    expect(await stored()).toEqual(["invoice", "plain 1", "plain 2"]);
    expect(files.size).toBe(1);
  } finally {
    Object.assign(attachmentStore, works);
  }
});

test("whichever database call fails, the next try leaves one email and one webhook", async () => {
  let names = 0;
  for (const when of ["before", "after"] as const) {
    for (let call = 1; ; call += 1) {
      const { d1, state } = faultyBinding(local.sqlite, [{ call, when }]);
      setDatabase(createDatabase(d1 as never));
      state.armed = true;
      const name = `${when}-${call}`;
      await arrives(name);
      const reached = state.calls >= call;
      setDatabase(local.db);
      expect(await arrives(name)).toBe(true);
      names += 1;
      expect((await stored()).filter((subject) => subject === name)).toEqual([name]);
      if (!reached) break;
    }
  }
  expect(names).toBeGreaterThan(6);
  expect(await local.db.select().from(webhookDeliveries)).toHaveLength(names);
  expect(await told(60)).toEqual([]);
});
