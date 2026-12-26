import "./support/d1-test-env";
import { afterAll, beforeAll, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { eq } from "drizzle-orm";
import {
  broadcastRecipients,
  broadcasts,
  contacts,
  emailSuppressions,
  events,
  messages,
} from "../src/db/schema";
import {
  createAudience,
  createContact,
  deleteAudience,
  deleteContact,
  deleteUnsubscribedContacts,
  importContacts,
} from "../src/lib/audiences";
import {
  cancelBroadcast,
  createBroadcast,
  pauseBroadcast,
  processBroadcastJob,
  resumeBroadcast,
  sendBroadcast,
  updateScheduledBroadcast,
  type BroadcastQueue,
} from "../src/lib/broadcasts";
import { DomainError } from "../src/lib/domain-core";
import { setJobQueueProducer } from "../src/lib/job-queue";
import { cancelEmail, rescheduleEmail, retryEmail } from "../src/lib/message-lifecycle";
import { queueEmail } from "../src/lib/messages";
import { postgresWorkerStore } from "../src/lib/postgres-worker-store";
import { RateLimitConfigurationError, RateLimitError } from "../src/lib/rate-limit-core";
import {
  createContactImport,
  createTopLevelContact,
  deleteTopLevelContact,
  updateTopLevelContact,
} from "../src/lib/segments";
import { createTemplate, publishTemplate } from "../src/lib/templates";
import { unsubscribe } from "../src/lib/unsubscribe";
import { createUnsubscribeToken } from "../src/lib/unsubscribe-core";
import { OutboundDeliveryError, processNextMessage } from "../src/lib/worker-core";
import { installD1TestDatabase, leaseHonouringQueue, seedOrgUsers } from "./d1-test-helpers";

/**
 * Faults in sending have come from combinations of steps that nobody thought to
 * try together, so these make up long random histories and check only what must
 * hold after every one: nobody gets a message twice, nobody is quietly missed,
 * nothing goes out after a cancel, and an unsubscribe is for good. PAPERBOY_HISTORIES raises the number and
 * PAPERBOY_HISTORY_SEED changes them.
 */
setDefaultTimeout(300_000);
const HISTORIES = Number(process.env.PAPERBOY_HISTORIES ?? 80);
let seed = Number(process.env.PAPERBOY_HISTORY_SEED ?? 20_261_226);

function random(below: number): number {
  seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
  return Math.floor((seed / 2_147_483_648) * below);
}
const pick = <T>(choices: readonly T[]): T => choices[random(choices.length)]!;

let log: ReturnType<typeof spyOn>;
beforeAll(() => {
  log = spyOn(console, "error").mockImplementation(() => undefined);
  setJobQueueProducer({ send: async () => undefined });
});
afterAll(() => {
  log.mockRestore();
  setJobQueueProducer(null);
});

async function organisation() {
  const local = installD1TestDatabase();
  const actor = { actorUserId: crypto.randomUUID(), orgId: crypto.randomUUID() };
  await seedOrgUsers(local, {
    members: [{ orgId: actor.orgId, role: "admin", userId: actor.actorUserId }],
    orgs: [actor.orgId],
  });
  const principal = { ...actor, apiKeyId: null as never, environment: "test" as const, scopes: null };
  return { actor, local, principal };
}

/** Refusing a step that makes no sense at that point is correct; other errors are not. */
function allowRefusal(error: { code?: string; message: string }): void {
  if (/^NOT_|^INVALID_TRANSITION$/.test(error.code ?? "")) return;
  if (error.message !== "worker died") throw error;
}

const BROADCAST_STEPS = [
  "process", "process", "process", "wait", "wait", "pause", "resume", "change audience",
  "change audience", "change subject", "send now", "reschedule", "opt out", "cancel",
] as const;

test("whatever happens to a broadcast, each reader gets it at most once and none is missed", async () => {
  for (let run = 0; run < HISTORIES; run += 1) {
    const { actor, local, principal } = await organisation();
    const history: string[] = [];
    let clock = Date.UTC(2030, 0, 1);
    const now = () => new Date(clock);
    const edits = { now, unsubscribeUrl: () => "https://paperboy.example/unsubscribe?token=t" };

    const audiences: string[] = [];
    for (const readers of [[0, 1, 2, 3, 4], [3, 4, 5, 6]]) {
      const { id } = await createAudience({ ...actor, payload: { name: `List ${audiences.length}` } });
      for (const reader of readers) {
        await createContact({ ...actor, audienceId: id, payload: { email: `r${reader}@example.net` } });
      }
      audiences.push(id);
    }
    const template = await createTemplate({ ...actor, payload: { name: "T", subject: "S", text: "Hi" } });
    await publishTemplate({ ...actor, templateId: template.id });
    const { id } = await createBroadcast(
      {
        payload: {
          audience_id: audiences[0],
          from: "news@example.org",
          name: "Edition",
          scheduled_for: new Date(clock + 60_000).toISOString(),
          template_id: template.id,
        },
        principal,
      },
      edits,
    );
    const broadcast = { ...actor, broadcastId: id };
    const accept = leaseHonouringQueue(local);
    const faulty: BroadcastQueue = async (input) => {
      const fault = random(16);
      if (fault === 0 || fault > 13) throw new RateLimitError("test", 1, 30);
      if (fault === 1) throw new DomainError("DOMAIN_NOT_VERIFIED");
      if (fault === 2) throw new RateLimitConfigurationError();
      if (fault === 3) throw new Error("worker died");
      if (fault === 4) await pauseBroadcast(broadcast);
      const accepted = await accept(input);
      if (fault === 5) throw new Error("worker died");
      return accepted;
    };
    const process = (queue: BroadcastQueue, maxRecipientsPerRun?: number) =>
      processBroadcastJob({ broadcastId: id, orgId: actor.orgId }, { maxRecipientsPerRun, now, queue });
    const sent = () => local.db.select({ to: messages.to }).from(messages);

    let sentWhenCancelled: number | null = null;
    const steps: Record<(typeof BROADCAST_STEPS)[number], () => Promise<unknown>> = {
      cancel: async () => {
        if (random(6) > 0) return;
        await cancelBroadcast(broadcast);
        sentWhenCancelled = (await sent()).length;
      },
      "change audience": () =>
        updateScheduledBroadcast({ ...broadcast, payload: { audience_id: pick(audiences) } }, edits),
      "change subject": () =>
        updateScheduledBroadcast({ ...broadcast, payload: { subject: `S${random(9)}` } }, edits),
      "opt out": () =>
        local.db
          .insert(emailSuppressions)
          .values({ email: `r${random(7)}@example.net`, orgId: actor.orgId, reason: "unsubscribed" })
          .onConflictDoNothing(),
      pause: () => pauseBroadcast(broadcast),
      process: () => process(faulty, 1 + random(4)),
      reschedule: () =>
        sendBroadcast(
          { ...broadcast, payload: { scheduled_at: new Date(clock + 90_000).toISOString() } },
          { now },
        ),
      resume: () => resumeBroadcast(broadcast, { now }),
      "send now": () => sendBroadcast({ ...broadcast, payload: {} }, { now }),
      wait: async () => {
        clock += pick([1_000, 31_000, 61_000, 301_000]);
      },
    };
    for (let step = 0; step < 6 + random(26); step += 1) {
      const name = pick(BROADCAST_STEPS);
      history.push(name);
      await steps[name]().catch(allowRefusal);
    }
    // Then everything works again and somebody resumes it whenever it stops.
    for (let round = 0; round < 40; round += 1) {
      clock += 400_000;
      await resumeBroadcast(broadcast, { now }).catch(allowRefusal);
      await process(accept);
    }

    const what = `after ${history.join(", ")}`;
    const readers = (await sent()).map(({ to }) => to[0]!);
    expect(new Set(readers).size, `sent twice ${what}`).toBe(readers.length);
    const [{ status }] = await local.db.select({ status: broadcasts.status }).from(broadcasts);
    expect(status, `not finished ${what}`).toBe(sentWhenCancelled === null ? "completed" : "cancelled");
    if (sentWhenCancelled !== null) {
      expect(readers.length, `sent after a cancel ${what}`).toBe(sentWhenCancelled);
    } else {
      const outcomes = await local.db
        .select({ email: broadcastRecipients.email, status: broadcastRecipients.status })
        .from(broadcastRecipients);
      const reached = outcomes.filter((outcome) => outcome.status === "queued");
      expect(reached.map(({ email }) => email).sort(), what).toEqual(readers.sort());
      const others = outcomes.filter((outcome) => outcome.status !== "queued");
      expect(others.filter((outcome) => outcome.status !== "suppressed"), `missed ${what}`).toEqual([]);
    }
    local.close();
  }
});

const EMAIL_STEPS = [
  "accept", "refuse", "busy", "busy", "wait", "wait", "send again", "reschedule", "cancel",
] as const;

test("whatever happens to an email, the provider accepts it at most once and it never gets stuck", async () => {
  for (let run = 0; run < HISTORIES; run += 1) {
    const { local, principal } = await organisation();
    const history: string[] = [];
    let clock = Date.now();
    const now = () => new Date(clock);
    const { id: messageId } = await queueEmail({
      payload: {
        from: "a@example.org",
        subject: "S",
        text: "Hi",
        to: "r@example.net",
        ...(random(2) ? { scheduled_at: new Date(clock + 60_000).toISOString() } : {}),
      },
      principal,
    });
    let accepted = 0;
    let cancelled = false;
    const deliver = (answer: "accept" | "busy" | "refuse") =>
      processNextMessage({
        adapter: {
          name: "random",
          async send() {
            expect(cancelled, `sent after a cancel: ${history.join(", ")}`).toBe(false);
            if (answer !== "accept") {
              throw new OutboundDeliveryError({ code: answer, reason: answer, retryable: answer === "busy" });
            }
            accepted += 1;
            return { providerMessageId: "accepted" };
          },
        },
        deliveryModes: ["test-sink"],
        messageId,
        now,
        store: postgresWorkerStore,
        workerId: `worker-${crypto.randomUUID()}`,
      });
    const steps: Record<(typeof EMAIL_STEPS)[number], () => Promise<unknown>> = {
      accept: () => deliver("accept"),
      busy: () => deliver("busy"),
      cancel: async () => {
        if (random(3) > 0) return;
        await cancelEmail({ messageId, now: now(), principal });
        cancelled = true;
      },
      refuse: () => deliver("refuse"),
      reschedule: () =>
        rescheduleEmail({
          messageId,
          now: now(),
          payload: { scheduled_at: new Date(clock + 120_000).toISOString() },
          principal,
        }),
      "send again": () => retryEmail({ messageId, now: now(), principal }),
      wait: async () => {
        clock += pick([1_000, 61_000, 301_000, 1_801_000, 7_201_000]);
      },
    };
    for (let step = 0; step < 4 + random(16); step += 1) {
      const name = pick(EMAIL_STEPS);
      history.push(name);
      await steps[name]().catch(allowRefusal);
    }
    clock += 7_201_000;
    await deliver("accept");

    const what = `after ${history.join(", ")}`;
    const [{ status }] = await local.db.select({ status: messages.status }).from(messages);
    expect(accepted, what).toBe(status === "sent" ? 1 : 0);
    expect(["cancelled", "failed", "sent"], what).toContain(status);
    const recorded = await local.db
      .select({ type: events.type })
      .from(events)
      .where(eq(events.messageId, messageId));
    expect(recorded.filter(({ type }) => type === "delivered"), what).toHaveLength(accepted);
    local.close();
  }
});

const PEOPLE = ["ada@example.net", "bo@example.net", "cy@example.net"];
const CONTACT_STEPS = [
  "add", "import", "add to organisation", "import to organisation", "rename", "delete contact",
  "delete list", "remove unsubscribed", "unsubscribe",
] as const;

// The suppression list is consulted when an audience is read, when a recipient's
// turn comes, and when a contact is added again. Any one of them is enough here,
// so this fails only once all three are gone or the link stops writing the list.
test("whatever happens to their contact, nobody who unsubscribed is sent a broadcast", async () => {
  const key = randomBytes(32);
  let kept = 0;
  let others = 0;
  for (let run = 0; run < HISTORIES; run += 1) {
    const { actor, local, principal } = await organisation();
    const history: string[] = [];
    const left = new Set<string>();
    const anyCase = (email: string) => pick([email, email.toUpperCase()]);
    const list = async () =>
      (await createAudience({ ...actor, payload: { name: crypto.randomUUID() } })).id;
    const lists = [await list(), await list()];
    const contact = async () => {
      const everyone = await local.db.select().from(contacts).orderBy(contacts.email, contacts.createdAt);
      return everyone.length ? pick(everyone) : null;
    };
    const remove = (one: typeof contacts.$inferSelect) =>
      one.audienceId
        ? deleteContact({ ...actor, audienceId: one.audienceId, contactId: one.id })
        : deleteTopLevelContact({ ...actor, contactId: one.id });
    const steps: Record<(typeof CONTACT_STEPS)[number], () => Promise<unknown>> = {
      add: () =>
        createContact({ ...actor, audienceId: pick(lists), payload: { email: anyCase(pick(PEOPLE)) } }),
      "add to organisation": () =>
        createTopLevelContact({ ...actor, payload: { email: anyCase(pick(PEOPLE)) } }),
      "delete contact": async () => {
        const one = await contact();
        if (one) await remove(one);
      },
      "delete list": async () => {
        const index = random(2);
        await deleteAudience({ ...actor, audienceId: lists[index]! });
        lists[index] = await list();
      },
      import: () =>
        importContacts({
          ...actor,
          audienceId: pick(lists),
          csv: `email,name\n${PEOPLE.map((email) => `${anyCase(email)},X`).join("\n")}`,
        }),
      "import to organisation": () =>
        createContactImport({
          ...actor,
          payload: {
            column_map: { email: "email" },
            csv: `email\n${PEOPLE.map(anyCase).join("\n")}\n`,
            on_conflict: pick(["skip", "upsert"]),
          },
        }),
      "remove unsubscribed": () => deleteUnsubscribedContacts({ ...actor, audienceId: pick(lists) }),
      rename: async () => {
        const one = await contact();
        if (one && !one.audienceId) {
          await updateTopLevelContact({ ...actor, contactId: one.id, payload: { first_name: "N" } });
        }
      },
      unsubscribe: async () => {
        const one = await contact();
        if (!one) return;
        const token = createUnsubscribeToken({ contactId: one.id, email: one.email, key, orgId: actor.orgId });
        // Old mail outlives the contact it was sent to.
        if (random(2)) await remove(one);
        await unsubscribe({ key, token });
        left.add(one.email);
      },
    };
    for (let step = 0; step < 8 + random(16); step += 1) {
      const name = pick(CONTACT_STEPS);
      history.push(name);
      await steps[name]().catch((error: { code?: string }) => {
        if (error.code !== "CONTACT_EXISTS") throw error;
      });
    }

    const template = await createTemplate({ ...actor, payload: { name: "T", subject: "S", text: "Hi" } });
    await publishTemplate({ ...actor, templateId: template.id });
    const queue = leaseHonouringQueue(local);
    for (const audience_id of lists) {
      await createBroadcast(
        {
          payload: { audience_id, from: "a@example.org", name: "B", template_id: template.id },
          principal,
        },
        { queue, unsubscribeUrl: () => "https://paperboy.example/unsubscribe?token=t" },
      ).catch((error: { code?: string }) => {
        if (error.code !== "AUDIENCE_EMPTY") throw error;
      });
    }
    const reached = (await local.db.select({ to: messages.to }).from(messages)).map(({ to }) => to[0]!);
    expect(reached.filter((email) => left.has(email)), `after ${history.join(", ")}`).toEqual([]);
    kept += left.size;
    others += reached.length;
    local.close();
  }
  // Both kinds of people took part, so an empty broadcast cannot pass for a safe one.
  expect(kept).toBeGreaterThan(HISTORIES / 2);
  expect(others).toBeGreaterThan(HISTORIES / 2);
});
