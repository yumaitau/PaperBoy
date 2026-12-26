/**
 * Sends a broadcast through the real queue consumer and cron while D1 fails once,
 * at every call it makes in turn, before and after the write commits. Whatever
 * the fault, each recipient must get the mail once and each webhook must arrive.
 */
import { afterAll, beforeAll, expect, setSystemTime, test } from "bun:test";
import { Database as SqliteDatabase } from "bun:sqlite";
import { eq } from "drizzle-orm";
import { createDatabase, setDatabase } from "../src/db/index";
import { applyLocalMigrations } from "../src/db/local";
import { orgs } from "../src/db/schema";
import { createSqliteD1Binding } from "../src/db/sqlite-d1";
import { createAudience, importContacts } from "../src/lib/audiences";
import { createBroadcast } from "../src/lib/broadcasts";
import { setJobQueueProducer, type JobMessage } from "../src/lib/job-queue";
import { createTemplate, publishTemplate } from "../src/lib/templates";
import { createWebhook } from "../src/lib/webhooks";
import type { CloudflareEmailBuilder } from "../src/lib/workers-runtime";
import { reconcile, runJob } from "../worker/jobs";
import { seedMember, seedOrg, seedVerifiedDomain } from "./helpers/d1-seed";

const MINUTE = 60_000;
const START = Date.parse("2026-12-01T00:00:00Z");
const DOMAIN = "news.example.com";
const READERS = ["a@example.net", "b@example.net", "c@example.net"];
const environment = {
  PAPERBOY_CLOUDFLARE_EMAIL_SENDER_DOMAINS: DOMAIN,
  PAPERBOY_PUBLIC_URL: "https://paperboy.example.com",
  PAPERBOY_UNSUBSCRIBE_SIGNING_KEY: Buffer.alloc(32, 7).toString("base64"),
  PAPERBOY_WEBHOOK_ENCRYPTION_KEY: Buffer.alloc(32, 9).toString("base64"),
};
const worker = globalThis as { __PAPERBOY_ENV__?: unknown };
const original = {
  consoleError: console.error,
  environment: Object.fromEntries(
    Object.keys(environment).map((name) => [name, process.env[name]]),
  ),
  fetch: globalThis.fetch,
  setTimeout: globalThis.setTimeout,
};

beforeAll(() => {
  Object.assign(process.env, environment);
  // Faults are logged by design, and retries should not take real time.
  console.error = () => {};
  globalThis.setTimeout = ((run: () => void) =>
    original.setTimeout(run, 0)) as typeof setTimeout;
});

afterAll(() => {
  for (const [name, value] of Object.entries(original.environment)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  console.error = original.consoleError;
  globalThis.fetch = original.fetch;
  globalThis.setTimeout = original.setTimeout;
  delete worker.__PAPERBOY_ENV__;
  setJobQueueProducer(null);
  setSystemTime();
});

type Fault = {
  /** Which D1 call fails, counting from 1. */
  call: number;
  /** Whether the write is lost, or commits and only its answer is lost. */
  when: "before" | "after";
};

type Statement = {
  all(): Promise<unknown>;
  bind(...values: unknown[]): Statement;
  raw(options?: unknown): Promise<unknown>;
  run(): Promise<unknown>;
};

function faultyBinding(sqlite: SqliteDatabase, fault: Fault | null) {
  const binding = createSqliteD1Binding(sqlite) as unknown as {
    batch(statements: Statement[]): Promise<unknown>;
    prepare(sql: string): Statement;
  };
  const inner = new WeakMap<Statement, Statement>();
  const state = { armed: false, calls: 0 };

  async function call(run: () => Promise<unknown>) {
    if (!state.armed) return run();
    state.calls += 1;
    const fails = state.calls === fault?.call;
    if (fails && fault?.when === "before") {
      throw new Error("D1_ERROR: Network connection lost.");
    }
    const result = await run();
    if (fails) throw new Error("D1_ERROR: Network connection lost.");
    return result;
  }
  function wrap(statement: Statement): Statement {
    const wrapped: Statement = {
      all: () => call(() => statement.all()),
      bind: (...values) => wrap(statement.bind(...values)),
      raw: (options) => call(() => statement.raw(options)),
      run: () => call(() => statement.run()),
    };
    inner.set(wrapped, statement);
    return wrapped;
  }
  return {
    d1: {
      batch: (statements: Statement[]) =>
        call(() => binding.batch(statements.map((entry) => inner.get(entry)!))),
      prepare: (sql: string) => wrap(binding.prepare(sql)),
    },
    state,
  };
}

async function sendBroadcastWith(fault: Fault | null, copiesOfEachJob = 1) {
  setSystemTime(new Date(START));
  const sqlite = new SqliteDatabase(":memory:", { strict: true });
  sqlite.exec("pragma foreign_keys = on");
  applyLocalMigrations(sqlite);
  const { d1, state } = faultyBinding(sqlite, fault);
  const db = createDatabase(d1 as never);
  setDatabase(db);

  const mailed: string[] = [];
  worker.__PAPERBOY_ENV__ = {
    EMAIL: {
      send: async (message: CloudflareEmailBuilder) => {
        mailed.push(String(message.to[0]));
        return { messageId: `accepted-${mailed.length}` };
      },
    },
  };
  const webhookIds: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.hostname === "cloudflare-dns.com") {
      const Answer =
        url.searchParams.get("type") === "A"
          ? [{ TTL: 60, data: "93.184.216.34", name: "hooks.example.com", type: 1 }]
          : [];
      return Response.json({ Answer, Status: 0 });
    }
    webhookIds.push(new Headers(init?.headers).get("webhook-id") ?? "");
    return new Response(null, { status: 204 });
  }) as typeof fetch;
  const queue: { at: number; body: JobMessage; retries: number }[] = [];
  setJobQueueProducer({
    send: async (body, options) => {
      const at = Date.now() + (options?.delaySeconds ?? 0) * 1_000;
      for (let copy = 0; copy < copiesOfEachJob; copy += 1) {
        queue.push({ at, body, retries: 0 });
      }
    },
  });

  const orgId = await seedOrg(db);
  const actorUserId = await seedMember(db, [orgId], undefined, "owner");
  await seedVerifiedDomain(db, orgId, DOMAIN);
  await db.update(orgs).set({ outboundProvider: "cloudflare-email" }).where(eq(orgs.id, orgId));
  await createWebhook({ actorUserId, orgId, payload: { url: "https://hooks.example.com/in" } });
  const audience = await createAudience({ actorUserId, orgId, payload: { name: "Readers" } });
  await importContacts({
    actorUserId,
    audienceId: audience.id,
    csv: ["email", ...READERS].join("\n"),
    orgId,
  });
  const template = await createTemplate({
    actorUserId,
    orgId,
    payload: { name: "News", subject: "News", text: "News" },
  });
  await publishTemplate({ actorUserId, orgId, templateId: template.id });
  await createBroadcast({
    payload: {
      audience_id: audience.id,
      from: `news@${DOMAIN}`,
      name: "News",
      template_id: template.id,
    },
    principal: { actorUserId, apiKeyId: null, environment: "live", orgId, scopes: null },
  });

  const unfinished = () =>
    (
      sqlite
        .query(
          `select (select count(*) from broadcasts where status <> 'completed')
                + (select count(*) from messages where status in ('queued', 'sending'))
                + (select count(*) from webhook_deliveries where status in ('queued', 'sending')) as n`,
        )
        .get() as { n: number }
    ).n;
  state.armed = true;
  // Run what is due, then let the per-minute cron pick up anything left behind.
  for (let minute = 1; minute <= 30; minute += 1) {
    const tick = START + minute * MINUTE;
    for (;;) {
      queue.sort((a, b) => a.at - b.at);
      if (!queue[0] || queue[0].at > tick) break;
      const job = queue.shift()!;
      setSystemTime(new Date(Math.max(job.at, Date.now())));
      try {
        await runJob(job.body);
      } catch {
        const retries = job.retries + 1;
        if (retries <= 5) queue.push({ at: Date.now() + 2 ** retries * 1_000, body: job.body, retries });
      }
    }
    if (unfinished() === 0) break;
    setSystemTime(new Date(tick));
    await reconcile().catch(() => {});
  }
  state.armed = false;

  const grouped = (column: string, table: string) =>
    sqlite
      .query(`select ${column} as value, count(*) as n from ${table} group by 1 order by 1`)
      .all();
  const outcome = {
    events: grouped("type", "events"),
    mailed: mailed.toSorted(),
    messages: grouped("status", "messages"),
    recipients: grouped("status", "broadcast_recipients"),
    webhookIds: webhookIds.length,
    webhooks: grouped("status", "webhook_deliveries"),
  };
  sqlite.close();
  return { calls: state.calls, outcome };
}

const DELIVERED_ONCE = {
  events: [
    { n: 3, value: "delivered" },
    { n: 3, value: "queued" },
  ],
  mailed: READERS,
  messages: [{ n: 3, value: "sent" }],
  recipients: [{ n: 3, value: "queued" }],
  webhookIds: 6,
  webhooks: [{ n: 6, value: "delivered" }],
};

test(
  "one database fault anywhere neither loses nor repeats mail or webhooks",
  async () => {
    const { calls, outcome } = await sendBroadcastWith(null);
    expect(outcome).toEqual(DELIVERED_ONCE);
    expect(calls).toBeGreaterThan(20);
    for (let call = 1; call <= calls; call += 1) {
      for (const when of ["before", "after"] as const) {
        const result = await sendBroadcastWith({ call, when });
        expect(result.outcome, `D1 call ${call} failed ${when} it ran`).toEqual(DELIVERED_ONCE);
      }
    }
  },
  90_000,
);

test("queue jobs that arrive twice change nothing", async () => {
  const { outcome } = await sendBroadcastWith(null, 2);
  expect(outcome).toEqual(DELIVERED_ONCE);
});
