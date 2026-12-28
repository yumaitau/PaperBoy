import "./support/d1-test-env";
import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import type { LocalDatabase } from "../src/db/local";
import { messages, webhookDeliveries } from "../src/db/schema";
import type { JobMessage } from "../src/lib/job-queue";
import { insertMessageEvent } from "../src/lib/message-events";
import { createWebhook } from "../src/lib/webhooks";
import { installD1TestDatabase } from "./d1-test-helpers";
import { seedMember, seedOrg } from "./helpers/d1-seed";

// The Next.js half of the Worker is not used here.
mock.module("vinext/server/fetch-handler", () => ({
  default: { fetch: async () => new Response() },
}));
const { default: worker } = await import("../worker/index");
await import("../worker/jobs");

let local: LocalDatabase;
const original = {
  error: console.error,
  fetch: globalThis.fetch,
  key: process.env.PAPERBOY_WEBHOOK_ENCRYPTION_KEY,
};
beforeEach(() => {
  local = installD1TestDatabase();
  process.env.PAPERBOY_WEBHOOK_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString("base64");
});
afterEach(() => {
  console.error = original.error;
  globalThis.fetch = original.fetch;
  if (original.key === undefined) delete process.env.PAPERBOY_WEBHOOK_ENCRYPTION_KEY;
  else process.env.PAPERBOY_WEBHOOK_ENCRYPTION_KEY = original.key;
  local.close();
});

const email = (orgId: string) => ({
  deliveryMode: "test-sink" as const,
  environment: "test" as const,
  from: "s@example.com",
  orgId,
  outboundProvider: "test-sink" as const,
  subject: "Hello",
  textBody: "Hello",
  to: ["reader@example.net"],
});

/** Hand the Worker a batch, and note what it says about each message. */
function consume(jobs: JobMessage[]) {
  const said: string[] = [];
  const batch = {
    messages: jobs.map((body, index) => ({
      ack: () => void said.push(`${index} done`),
      attempts: 3,
      body,
      retry: ({ delaySeconds }: { delaySeconds: number }) =>
        void said.push(`${index} again in ${delaySeconds} s`),
    })),
  };
  const context = { waitUntil() {} };
  return { finished: worker.queue(batch as never, {} as never, context as never), said };
}

test("mail does not wait for another customer's webhook endpoint that never answers", async () => {
  let release = () => {};
  const silence = new Promise<void>((resolve) => (release = resolve));
  let waiting = 0;
  globalThis.fetch = (async (input: string | URL | Request) => {
    if (String(input).startsWith("https://cloudflare-dns.com/")) {
      const Answer = String(input).includes("type=AAAA") ? [] : [{ data: "93.184.216.34", type: 1 }];
      return Response.json({ Answer, Status: 0 });
    }
    waiting += 1;
    await silence;
    return new Response(null, { status: 204 });
  }) as typeof fetch;

  const [noisy, quiet] = [await seedOrg(local.db), await seedOrg(local.db)];
  await createWebhook({
    actorUserId: await seedMember(local.db, [noisy]),
    orgId: noisy,
    payload: { url: "https://silent.example.com/hook" },
  });
  const [theirs] = await local.db.insert(messages).values(email(noisy)).returning();
  for (let event = 0; event < 9; event += 1) {
    await insertMessageEvent({ data: {}, messageId: theirs.id, type: "deferred" });
  }
  const events = await local.db.select().from(webhookDeliveries);
  const [ours] = await local.db.insert(messages).values(email(quiet)).returning();

  const { finished, said } = consume([
    ...events.map(({ id }) => ({ deliveryId: id, kind: "webhook" as const })),
    { kind: "message", messageId: ours.id },
  ]);
  for (let turn = 0; turn < 500 && (said.length === 0 || waiting < 9); turn += 1) await Bun.sleep(10);
  // All nine are still waiting for an answer, and the email has gone.
  expect({ said: [...said], waiting }).toEqual({ said: ["9 done"], waiting: 9 });
  release();
  await finished;
  expect(said.toSorted()).toEqual(Array.from({ length: 10 }, (_, index) => `${index} done`));
});

test("a job that fails is tried again later, and the others are done", async () => {
  console.error = () => {};
  const orgId = await seedOrg(local.db);
  const [first, second] = await local.db.insert(messages).values([email(orgId), email(orgId)]).returning();
  local.sqlite.exec(
    `create trigger broken before update on messages when old.id = '${first.id}' begin select raise(abort, 'broken'); end`,
  );
  const { finished, said } = consume([
    { kind: "message", messageId: first.id },
    { kind: "message", messageId: second.id },
    null as never,
  ]);
  await finished;
  expect(said).toEqual(["0 again in 8 s", "1 done", "2 done"]);
});
