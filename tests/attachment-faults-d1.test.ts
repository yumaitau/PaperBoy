/**
 * Sends and receives an email with attachments while D1 or the bucket fails, at
 * every call in turn, before and after it took effect. An email that is there
 * must have its attachments, and one that is not must leave nothing behind.
 */
import { afterEach, expect, test } from "bun:test";
import { Database as SqliteDatabase } from "bun:sqlite";
import { createDatabase, setDatabase } from "../src/db/index";
import { applyLocalMigrations } from "../src/db/local";
import { type AttachmentStore, attachmentStore as appStore } from "../src/lib/attachment-storage";
import { receiveInboundEmail } from "../src/lib/inbound";
import { setJobQueueProducer } from "../src/lib/job-queue";
import { queueEmail } from "../src/lib/messages";
import { postgresWorkerStore as store } from "../src/lib/postgres-worker-store";
import { processNextMessage } from "../src/lib/worker-core";
import { seedOrg, seedVerifiedDomain } from "./helpers/d1-seed";
import { type Fault, faultyBinding } from "./support/faulty-d1";

const DOMAIN = "shop.example.com";
const FILES = ["first file", "second file"];
const mime = [
  "From: reader@example.net",
  `To: orders@${DOMAIN}`,
  "Subject: Two files",
  "Message-ID: <two-files@example.net>",
  "MIME-Version: 1.0",
  'Content-Type: multipart/mixed; boundary="part"',
  "",
  "--part",
  "Content-Type: text/plain",
  "",
  "Attached.",
  ...FILES.flatMap((content, index) => [
    "--part",
    `Content-Type: text/plain; name="${index}.txt"`,
    `Content-Disposition: attachment; filename="${index}.txt"`,
    "",
    content,
  ]),
  "--part--",
  "",
].join("\r\n");

let sqlite: SqliteDatabase | undefined;
afterEach(() => {
  setJobQueueProducer(null);
  sqlite?.close();
});

type Work = "receive" | "send";
type Faults = { bucket?: Fault; database?: Fault[] };

async function attempt(work: Work, faults: Faults = {}, bucket?: AttachmentStore) {
  sqlite?.close();
  sqlite = new SqliteDatabase(":memory:", { strict: true });
  sqlite.exec("pragma foreign_keys = on");
  applyLocalMigrations(sqlite);
  const { d1, state } = faultyBinding(sqlite, faults.database ?? []);
  const db = createDatabase(d1 as never);
  setDatabase(db);
  const jobs: unknown[] = [];
  setJobQueueProducer({ send: async (body) => void jobs.push(body) });
  const orgId = await seedOrg(db);
  await seedVerifiedDomain(db, orgId, DOMAIN);

  const blobs = new Map<string, Buffer>();
  let puts = 0;
  const attachmentStore: AttachmentStore = bucket ?? {
    delete: async (key) => void blobs.delete(key),
    put: async ({ content, storageKey }) => {
      puts += 1;
      const fails = puts === faults.bucket?.call;
      if (fails && faults.bucket?.when === "before") throw new Error("Bucket unavailable");
      blobs.set(storageKey, content);
      if (fails) throw new Error("Bucket unavailable");
    },
    read: async (key) => blobs.get(key)!,
  };

  state.armed = true;
  const accepted = await (
    work === "receive"
      ? receiveInboundEmail({
          attachmentStore,
          payload: { email: mime },
          principal: { environment: "live", orgId },
        })
      : queueEmail({
          attachmentStore,
          payload: {
            attachments: FILES.map((content, index) => ({
              content: Buffer.from(content).toString("base64"),
              filename: `${index}.txt`,
            })),
            from: `orders@${DOMAIN}`,
            subject: "Two files",
            text: "Attached.",
            to: "reader@example.net",
          },
          principal: { actorUserId: null, apiKeyId: null, environment: "test", orgId, scopes: null },
        })
  ).then(
    (email) => ("discarded" in email ? null : email),
    () => null,
  );
  state.armed = false;

  const [emails, attachments] =
    work === "receive"
      ? ["received_emails", "received_email_attachments"]
      : ["messages", "message_attachments"];
  const ids = sqlite.query(`select id from ${emails}`).all() as { id: string }[];
  const keys = sqlite.query(`select storage_key as key from ${attachments}`).all() as { key: string }[];
  return {
    acceptedId: accepted?.id ?? null,
    calls: state.calls,
    ids: ids.map((row) => row.id),
    leftOver: [...blobs.keys()].filter((key) => !keys.some((row) => row.key === key)).length,
    readable: keys.filter((row) => blobs.has(row.key)).length,
    stored: keys.length,
  };
}

for (const work of ["send", "receive"] as const) {
  test(`${work}: one fault leaves a whole email, or none`, async () => {
    const clean = await attempt(work);
    expect(clean).toMatchObject({ ids: [clean.acceptedId], leftOver: 0, readable: 2, stored: 2 });

    let lostAnswers = 0;
    for (const when of ["before", "after"] as const) {
      const faults: Faults[] = [
        ...FILES.map((_, index) => ({ bucket: { call: index + 1, when } })),
        ...Array.from({ length: clean.calls }, (_, index) => ({ database: [{ call: index + 1, when }] })),
      ];
      for (const fault of faults) {
        const result = await attempt(work, fault);
        const whole = result.ids.length === 1;
        const said = JSON.stringify({ fault, result });
        // Who asked must be told the truth, or asking again makes a second email.
        expect(result.ids, said).toEqual(result.acceptedId ? [result.acceptedId] : []);
        expect(result, said).toMatchObject(
          whole ? { leftOver: 0, readable: 2, stored: 2 } : { leftOver: 0, readable: 0, stored: 0 },
        );
        if (whole && fault.database) lostAnswers += 1;
      }
    }
    expect(lostAnswers).toBeGreaterThan(0);
  });

  test(`${work}: attachments stay when nobody can say whether the email was stored`, async () => {
    const { calls } = await attempt(work);
    let unknown = 0;
    for (let first = 1; first <= calls; first += 1) {
      const result = await attempt(work, {
        database: Array.from({ length: 20 }, (_, index) => ({ call: first + index, when: "after" as const })),
      });
      expect(result.readable, `Database lost from call ${first}`).toBe(result.stored);
      if (result.stored === 2 && result.acceptedId === null) unknown += 1;
    }
    expect(unknown).toBe(1);
  });
}

test("an email waits while its attachments cannot be read, and says why", async () => {
  const original = { ...appStore };
  const blobs = new Map<string, Buffer>();
  let reachable = false;
  Object.assign(appStore, {
    put: async ({ content, storageKey }) => void blobs.set(storageKey, content),
    read: async (key) => {
      if (!reachable) throw new Error("Bucket unavailable");
      return blobs.get(key)!;
    },
  } satisfies Partial<AttachmentStore>);
  try {
    const { acceptedId: messageId } = await attempt("send", {}, appStore);
    const mailed: string[][] = [];
    const deliver = (minutes: number) =>
      processNextMessage({
        adapter: {
          name: "test",
          send: async ({ attachments }) => {
            mailed.push(attachments.map(({ content }) => content.toString()));
            return { providerMessageId: "accepted" };
          },
        },
        deliveryModes: ["test-sink"],
        messageId: messageId!,
        now: () => new Date(Date.now() + minutes * 60_000),
        store,
        workerId: "test",
      });
    const row = () =>
      sqlite!.query("select status, last_error_code as code, failure_reason as reason from messages").get();

    expect(await deliver(0)).toMatchObject({ state: "retry" });
    expect(row()).toEqual({
      code: "attachments_unavailable",
      reason: "The email's attachments could not be read from storage.",
      status: "queued",
    });
    reachable = true;
    expect(await deliver(60)).toMatchObject({ state: "sent" });
    expect(mailed).toEqual([FILES]);
  } finally {
    Object.assign(appStore, original);
  }
});
