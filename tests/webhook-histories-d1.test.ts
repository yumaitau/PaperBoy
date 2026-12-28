import "./support/d1-test-env";
import {
  afterAll,
  beforeAll,
  expect,
  setDefaultTimeout,
  setSystemTime,
  spyOn,
  test,
} from "bun:test";
import { messages, webhookDeliveries } from "../src/db/schema";
import { receiveInboundEmail } from "../src/lib/inbound";
import {
  flushJobDispatches,
  reconcilePendingJobs,
  setJobQueueProducer,
  type JobMessage,
} from "../src/lib/job-queue";
import { insertMessageEvent } from "../src/lib/message-events";
import { postgresWebhookStore } from "../src/lib/postgres-webhook-store";
import { verifyWebhookSignature } from "../src/lib/webhook-core";
import { postWebhook, type WebhookClaim } from "../src/lib/webhook-worker-core";
import {
  createWebhook,
  deleteWebhook,
  replayFailedWebhookEvents,
  replayWebhookEvent,
  updateWebhook,
} from "../src/lib/webhooks";
import { runJob } from "../worker/jobs";
import { installD1TestDatabase, seedOrgUsers } from "./d1-test-helpers";

/**
 * Random histories of endpoints being added, moved, switched off and deleted
 * while receivers fail, workers die and the queue loses or repeats jobs. After
 * every one: each event reaches each endpoint that was on when it happened,
 * only at the address the endpoint has now, and not again once accepted.
 * PAPERBOY_HISTORIES raises the number and PAPERBOY_HISTORY_SEED changes them.
 */
setDefaultTimeout(300_000);
const HISTORIES = Number(process.env.PAPERBOY_HISTORIES ?? 150);
const SEED = Number(process.env.PAPERBOY_HISTORY_SEED ?? 20_261_227);
const MINUTE = 60_000;
const RETRY_AFTER_MINUTES = [1, 5, 30, 120, 240, 240, 240, 240, 240, 240];

function generator(seed: number) {
  let state = seed >>> 0;
  const below = (limit: number) => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return Math.floor((((t ^ (t >>> 14)) >>> 0) / 4_294_967_296) * limit);
  };
  return { below, pick: <T>(choices: readonly T[]): T => choices[below(choices.length)]! };
}

type Endpoint = { id: string; number: number; on: boolean; secret: string; url: string };
/** What should become of one event at one endpoint. */
type Expected = {
  attempts: number;
  /** The receiver's last answer that a living worker heard. */
  heard: "accepted" | "nothing" | "refused" | "unavailable";
  /** The silent worker that still has it, if no other has taken it since. */
  heldBy?: string;
  notBefore: number;
};

const originalFetch = globalThis.fetch;
const originalKey = process.env.PAPERBOY_WEBHOOK_ENCRYPTION_KEY;
let log: ReturnType<typeof spyOn>;
beforeAll(() => {
  log = spyOn(console, "error").mockImplementation(() => undefined);
  process.env.PAPERBOY_WEBHOOK_ENCRYPTION_KEY = Buffer.alloc(32, 21).toString("base64");
});
afterAll(() => {
  log.mockRestore();
  globalThis.fetch = originalFetch;
  setJobQueueProducer(null);
  setSystemTime();
  if (originalKey === undefined) delete process.env.PAPERBOY_WEBHOOK_ENCRYPTION_KEY;
  else process.env.PAPERBOY_WEBHOOK_ENCRYPTION_KEY = originalKey;
});

const STEPS = [
  "event", "event", "event", "work", "work", "work", "work", "work", "work", "wait", "wait",
  "cron", "cron", "add", "off", "on", "on", "move", "delete", "send again", "send failed again",
  "worker dies",  "worker returns", "worker returns",
] as const;
const CHANGES = ["off", "on", "move", "delete", "send again", "send failed again"] as const;
const ANSWERS = [204, 204, 204, 200, 503, 500, 429, 408, 400, 410, 302, "no answer"] as const;
const OUTAGE = [503, 503, "no answer", 429, 204] as const;

test("whatever happens to its endpoint, an event arrives where it should and is not repeated", async () => {
  const seen = { accepted: 0, late: 0, midway: 0, moved: 0, refused: 0, repeated: 0, rescued: 0, spent: 0 };

  for (let run = 0; run < HISTORIES; run += 1) {
    const { below, pick } = generator(SEED + run * 7_919);
    const history: string[] = [];
    let clock = Date.UTC(2030, 0, 1);
    const wait = (minutes: number) => setSystemTime(new Date((clock += minutes * MINUTE)));
    wait(0);

    const local = installD1TestDatabase();
    const actor = { actorUserId: crypto.randomUUID(), orgId: crypto.randomUUID() };
    await seedOrgUsers(local, {
      members: [{ orgId: actor.orgId, role: "admin", userId: actor.actorUserId }],
      orgs: [actor.orgId],
    });

    const queue: { due: number; job: JobMessage }[] = [];
    setJobQueueProducer({
      send: async (job, options) => {
        if (job.kind !== "webhook") return; // Sending the emails is not the point here.
        if (below(10) === 0) return; // Lost: the cron has to notice.
        queue.push({ due: clock + (options?.delaySeconds ?? 0) * 1_000, job });
      },
    });

    const endpoints: Endpoint[] = [];
    const expected = new Map<string, Expected>();
    const key = (endpoint: Endpoint, eventId: string) => `${endpoint.number} ${eventId}`;
    let made = 0;
    let moves = 0;
    let healthy = false;
    let settling = false;
    const outage = below(3) === 0;
    let dying = false;
    let midway = false;
    const faults: string[] = [];
    const silent: { claim: WebhookClaim; endpoint: Endpoint; workerId: string }[] = [];

    async function change(step: (typeof CHANGES)[number]) {
      const endpoint = endpoints[below(endpoints.length)];
      if (!endpoint) return;
      const target = { ...actor, webhookId: endpoint.id };
      history.push(`${step} ${endpoint.number}`);
      if (step === "on" || step === "off") {
        await updateWebhook({ ...target, payload: { enabled: step === "on" } });
        endpoint.on = step === "on";
      } else if (step === "move") {
        const url = `https://hooks.example.com/${endpoint.number}/${(moves += 1)}`;
        await updateWebhook({ ...target, payload: { url } });
        endpoint.url = url;
        seen.moved += 1;
      } else if (step === "delete") {
        if (below(3) > 0) return;
        await deleteWebhook(target);
        endpoints.splice(endpoints.indexOf(endpoint), 1);
        for (const name of expected.keys()) {
          if (name.startsWith(`${endpoint.number} `)) expected.delete(name);
        }
      } else if (step === "send failed again") {
        const outcome = await replayFailedWebhookEvents(target).then(
          ({ replayed }) => replayed,
          (error: { code?: string }) => error.code,
        );
        const refused = [...expected].filter(
          ([name, event]) => name.startsWith(`${endpoint.number} `) && event.heard === "refused",
        );
        const allowed = endpoint.on ? refused.length : "ENDPOINT_DISABLED";
        if (outcome !== allowed) faults.push(`send failed again gave ${outcome}, not ${allowed}`);
        if (!endpoint.on) return;
        seen.rescued += refused.length;
        for (const [name] of refused) {
          expected.set(name, { attempts: 0, heard: "nothing", notBefore: clock });
        }
      } else {
        const rows = (await local.db.select().from(webhookDeliveries)).filter(
          (row) => row.endpointId === endpoint.id,
        );
        if (rows.length === 0) return;
        const row = pick(rows);
        const outcome = await replayWebhookEvent({ ...target, eventId: row.id }).then(
          () => "again",
          (error: { code?: string }) => error.code,
        );
        const allowed =
          !endpoint.on ? "ENDPOINT_DISABLED" : row.status === "sending" ? "EVENT_IN_PROGRESS" : "again";
        if (outcome !== allowed) faults.push(`send again gave ${outcome}, not ${allowed}`);
        if (outcome === "again") {
          expected.set(key(endpoint, (row.eventId ?? row.receivedEmailId)!), {
            attempts: 0,
            heard: "nothing",
            notBefore: clock,
          });
        }
      }
    }

    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith("https://cloudflare-dns.com/")) {
        return Response.json({ Answer: [{ data: "93.184.216.34", type: 1 }], Status: 0 });
      }
      const headers = new Headers(init?.headers);
      const eventId = headers.get("webhook-id") ?? "";
      const endpoint = endpoints.find((candidate) => candidate.url === url);
      history.push(`post ${url.slice(25)} ${eventId.slice(0, 4)}`);
      if (!endpoint) {
        faults.push(`posted to ${url}, where no endpoint is`);
        return new Response(null, { status: 503 });
      }
      if (!endpoint.on) faults.push(`posted to endpoint ${endpoint.number} while it was off`);
      const event = expected.get(key(endpoint, eventId));
      if (!event) {
        faults.push(`endpoint ${endpoint.number} got an event it should not have`);
        return new Response(null, { status: 503 });
      }
      if (event.heard === "accepted") faults.push("posted again after it was accepted");
      if (event.heard === "refused") faults.push("posted again after it was refused for good");
      if (clock < event.notBefore) faults.push("tried again too soon");
      const signed = verifyWebhookSignature({
        body: String(init?.body),
        headers,
        now: new Date(clock),
        secret: endpoint.secret,
      });
      if (!signed) faults.push("the signature did not match");

      // Someone changes the endpoint while its receiver is still thinking.
      if (!settling && !dying && !midway && below(6) === 0) {
        midway = true;
        seen.midway += 1;
        await change(pick(CHANGES));
        midway = false;
      }

      event.attempts += 1;
      delete event.heldBy;
      const answer = healthy ? 204 : pick(outage ? OUTAGE : ANSWERS);
      history.push(`answer ${answer}${dying ? ", worker dead" : ""}`);
      if (dying) {
        event.notBefore = clock + 5 * MINUTE;
      } else if (answer === 204 || answer === 200) {
        event.heard = "accepted";
        seen.accepted += 1;
      } else if (answer === 400 || answer === 410 || answer === 302) {
        event.heard = "refused";
        seen.refused += 1;
      } else {
        event.heard = "unavailable";
        event.notBefore = clock + (RETRY_AFTER_MINUTES[event.attempts - 1] ?? 0) * MINUTE;
        if (event.attempts > RETRY_AFTER_MINUTES.length) {
          event.heard = "refused";
          seen.spent += 1;
        }
      }
      if (answer === "no answer") throw new TypeError("connection refused");
      return new Response(null, { status: answer });
    }) as typeof fetch;

    async function add() {
      if (endpoints.length >= 3) return;
      const number = (made += 1);
      const url = `https://hooks.example.com/${number}/0`;
      const { endpoint, signingSecret } = await createWebhook({ ...actor, payload: { url } });
      endpoints.push({ id: endpoint.id, number, on: true, secret: signingSecret!, url });
      history.push(`add ${number}`);
    }

    async function event() {
      let eventId: string;
      if (below(3) === 0) {
        const received = await receiveInboundEmail({
          payload: {
            from: "sender@example.org",
            message_id: `<${crypto.randomUUID()}@example.org>`,
            subject: "Hello",
            text: "Hello",
            to: ["reader@example.net"],
          },
          principal: { environment: "test", orgId: actor.orgId },
        });
        if (!("id" in received)) throw new Error("The test's mail was discarded.");
        eventId = received.id;
      } else {
        const [message] = await local.db
          .insert(messages)
          .values({
            from: "sender@example.org",
            orgId: actor.orgId,
            subject: "Hello",
            textBody: "Hello",
            to: ["reader@example.net"],
          })
          .returning();
        eventId = (await insertMessageEvent({ messageId: message!.id, type: "queued" })).id;
      }
      history.push(`event ${eventId.slice(0, 4)}`);
      for (const endpoint of endpoints) {
        if (!endpoint.on) continue;
        expected.set(key(endpoint, eventId), { attempts: 0, heard: "nothing", notBefore: clock });
      }
    }

    async function work() {
      await flushJobDispatches();
      const due = queue.findIndex((entry) => entry.due <= clock);
      if (due < 0) return;
      // Queues deliver at least once, so now and then two workers get one job.
      const [{ job }] = queue.splice(due, 1) as [(typeof queue)[number]];
      const twice = below(4) === 0;
      if (twice) seen.repeated += 1;
      await Promise.all([runJob(job), ...(twice ? [runJob(job)] : [])]);
    }

    async function cron() {
      await reconcilePendingJobs();
      await flushJobDispatches();
    }

    /** A worker takes an event, perhaps posts it, and goes silent. */
    async function workerDies() {
      const workerId = `silent-${crypto.randomUUID()}`;
      const claim = await postgresWebhookStore.claim({
        leaseExpiresAt: new Date(clock + 5 * MINUTE),
        now: new Date(clock),
        workerId,
      });
      if (!claim) return;
      history.push(`worker dies with ${claim.eventId.slice(0, 4)}`);
      const endpoint = endpoints.find(({ id }) => id === claim.endpointId)!;
      const event = expected.get(key(endpoint, claim.eventId));
      if (below(2) === 0) {
        dying = true;
        await postWebhook({ claim, now: new Date(clock) }).catch(() => undefined);
        dying = false;
      } else if (event) {
        event.attempts += 1;
        event.notBefore = clock + 5 * MINUTE;
      }
      if (event) event.heldBy = workerId;
      silent.push({ claim, endpoint, workerId });
    }

    /** It reports after all. That counts only if nothing has happened since. */
    async function workerReturns() {
      if (silent.length === 0) return;
      const [{ claim, endpoint, workerId }] = silent.splice(below(silent.length), 1) as [
        (typeof silent)[number],
      ];
      const event = expected.get(key(endpoint, claim.eventId));
      const report = {
        attemptCount: claim.attemptCount,
        deliveryId: claim.id,
        now: new Date(clock),
        workerId,
      };
      const accepted = below(2) === 0;
      const counted = accepted
        ? await postgresWebhookStore.markDelivered({ ...report, responseStatus: 204 })
        : await postgresWebhookStore.markRetry({
            ...report,
            code: "webhook_http_503",
            nextAttemptAt: new Date(clock + MINUTE),
            reason: "Webhook endpoint returned 503.",
            responseStatus: 503,
          });
      history.push(`worker returns with ${claim.eventId.slice(0, 4)}, ${counted ? "" : "not "}counted`);
      if (!event) return;
      if (counted !== (event.heldBy === workerId)) faults.push(`a late report was ${counted}`);
      if (event.heldBy !== workerId) {
        seen.late += 1;
        return;
      }
      delete event.heldBy;
      event.heard = accepted ? "accepted" : "unavailable";
      event.notBefore = clock + MINUTE;
    }

    await add();
    for (let step = 0; step < 120 && faults.length === 0; step += 1) {
      const next = pick(STEPS);
      if (next === "event") await event();
      else if (next === "work") await work();
      else if (next === "wait") wait(pick([1, 2, 6, 31, 121]));
      else if (next === "cron") await cron();
      else if (next === "add") await add();
      else if (next === "worker dies") await workerDies();
      else if (next === "worker returns") await workerReturns();
      else await change(next);
    }

    // Then every endpoint is on, receivers recover, and there is time for every retry.
    settling = true;
    for (const endpoint of endpoints) {
      await updateWebhook({ ...actor, payload: { enabled: true }, webhookId: endpoint.id });
      endpoint.on = true;
    }
    for (let round = 0; round < 40 && faults.length === 0; round += 1) {
      // An outage goes on long enough to use up the attempts of what is waiting.
      healthy = !outage || round >= RETRY_AFTER_MINUTES.length;
      wait(241);
      await cron();
      while (queue.some((entry) => entry.due <= clock)) await work();
      const rows = await local.db.select().from(webhookDeliveries);
      const waiting = rows.filter(
        ({ endpointId, status }) =>
          endpoints.some(({ id }) => id === endpointId) &&
          (status === "queued" || status === "sending"),
      );
      if (waiting.length === 0) break;
    }

    const rows = await local.db.select().from(webhookDeliveries);
    for (const endpoint of endpoints) {
      const recorded = new Map(
        rows
          .filter((row) => row.endpointId === endpoint.id)
          .map((row) => [(row.eventId ?? row.receivedEmailId)!, row.status]),
      );
      for (const [name, { heard }] of expected) {
        const [number, eventId] = name.split(" ") as [string, string];
        if (Number(number) !== endpoint.number) continue;
        const status = recorded.get(eventId);
        const wanted = heard === "accepted" ? "delivered" : heard === "refused" ? "failed" : "an end";
        if (status !== wanted) faults.push(`event ${eventId.slice(0, 4)} is ${status}, not ${wanted}`);
        recorded.delete(eventId);
      }
      for (const eventId of recorded.keys()) {
        faults.push(`endpoint ${endpoint.number} was given event ${eventId.slice(0, 4)}`);
      }
    }
    local.close();
    if (faults.length > 0) {
      throw new Error(`history ${run}: ${faults[0]}\n${history.slice(-120).join("; ")}`);
    }
  }

  // The histories are only worth something if these things truly happened.
  for (const [what, count] of Object.entries(seen)) {
    expect(`${what} ${count > 0}`).toBe(`${what} true`);
  }
  if (process.env.PAPERBOY_HISTORIES) console.log(seen);
});
