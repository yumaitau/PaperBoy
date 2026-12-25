import { setDatabase, type Database } from "../src/db";
import { and, eq, sql } from "drizzle-orm";
import { installTestDatabase, type LocalDatabase } from "../src/db/local";
import {
  broadcastRecipients,
  broadcasts,
  messages,
  orgMembers,
  orgs,
  users,
} from "../src/db/schema";
import type { BroadcastQueue } from "../src/lib/broadcasts";

/** D1 rejects statements with more than 100 bound parameters. */
export const D1_MAX_BOUND_PARAMETERS = 100;

/**
 * A migrated in-memory database that also enforces D1's bound-parameter cap,
 * which bun:sqlite does not, so chunking regressions fail locally.
 */
export function installD1TestDatabase(): LocalDatabase {
  const local = installTestDatabase();
  const query = local.sqlite.query.bind(local.sqlite);
  local.sqlite.query = ((source: string) => {
    const statement = query(source);
    if (statement.paramsCount > D1_MAX_BOUND_PARAMETERS) {
      throw new Error(
        `D1 limit: statement binds ${statement.paramsCount} parameters (max ${D1_MAX_BOUND_PARAMETERS}).`,
      );
    }
    return statement;
  }) as typeof local.sqlite.query;
  return local;
}

export async function seedOrgUsers(
  local: LocalDatabase,
  input: {
    orgs: string[];
    members: { orgId: string; role: string; userId: string }[];
  },
): Promise<void> {
  await local.db
    .insert(orgs)
    .values(input.orgs.map((id) => ({ id, name: `Org ${id.slice(0, 8)}` })));
  const userIds = [...new Set(input.members.map((member) => member.userId))];
  await local.db.insert(users).values(
    userIds.map((id) => ({ email: `${id}@example.com`, id, name: "Tester" })),
  );
  await local.db.insert(orgMembers).values(input.members);
}

/** True when the real queueEmail can run on the D1 stand-in (messages port landed). */
export async function queueEmailRunsOnD1(): Promise<boolean> {
  const source = await Bun.file(
    new URL("../src/lib/messages.ts", import.meta.url),
  ).text();
  return !source.includes("db.transaction(");
}

/**
 * Test double for queueEmail's broadcast contract: it honours the recipient
 * lease (replay a linked message, reject a stale lease) and atomically creates
 * the message and links the recipient in one guarded D1 batch.
 */
export function leaseHonouringQueue(local: LocalDatabase): BroadcastQueue & {
  calls: Parameters<BroadcastQueue>[0][];
} {
  const calls: Parameters<BroadcastQueue>[0][] = [];
  const queue = (async (input) => {
    calls.push(input);
    const lease = input.broadcastRecipient;
    if (!lease) throw new Error("test queue only handles broadcast sends");
    const payload = input.payload as {
      from: string;
      html?: string;
      subject: string;
      tags?: { name: string; value: string }[];
      text?: string;
      to: string[];
    };
    const [recipient] = await local.db
      .select({
        messageId: broadcastRecipients.messageId,
        status: broadcastRecipients.status,
        updatedAt: broadcastRecipients.updatedAt,
      })
      .from(broadcastRecipients)
      .innerJoin(broadcasts, eq(broadcasts.id, broadcastRecipients.broadcastId))
      .where(
        and(
          eq(broadcastRecipients.id, lease.recipientId),
          eq(broadcasts.id, lease.broadcastId),
          eq(broadcasts.orgId, input.principal.orgId),
        ),
      )
      .limit(1);
    if (!recipient) throw new Error("Broadcast recipient is unavailable.");
    if (recipient.messageId) {
      return {
        id: recipient.messageId,
        replayed: true,
        status: "queued",
      } as unknown as Awaited<ReturnType<BroadcastQueue>>;
    }
    if (
      recipient.status !== "processing" ||
      recipient.updatedAt.getTime() !== lease.claimedAt.getTime()
    ) {
      throw new Error("Broadcast recipient lease is no longer current.");
    }

    const id = crypto.randomUUID();
    const now = new Date();
    const leaseHeld = sql`exists (select 1 from ${broadcastRecipients} where ${broadcastRecipients.id} = ${lease.recipientId} and ${broadcastRecipients.status} = 'processing' and ${broadcastRecipients.messageId} is null and ${broadcastRecipients.updatedAt} = ${lease.claimedAt.getTime()})`;
    await local.db.batch([
      local.db.run(sql`
        insert into ${messages}
          (id, org_id, api_key_id, "from", "to", subject, html, text, tags,
           environment, delivery_mode, outbound_provider, status,
           next_attempt_at, created_at, updated_at)
        select ${id}, ${input.principal.orgId}, ${input.principal.apiKeyId},
               ${payload.from}, ${JSON.stringify(payload.to)}, ${payload.subject},
               ${payload.html ?? null}, ${payload.text ?? null},
               ${JSON.stringify(payload.tags ?? [])}, ${input.principal.environment},
               'test-sink', 'test-sink', 'queued',
               ${now.getTime()}, ${now.getTime()}, ${now.getTime()}
        where ${leaseHeld}
      `),
      local.db
        .update(broadcastRecipients)
        .set({ messageId: id, processedAt: now, status: "queued", updatedAt: now })
        .where(
          and(
            eq(broadcastRecipients.id, lease.recipientId),
            sql`exists (select 1 from ${messages} where ${messages.id} = ${id})`,
          ),
        ),
    ]);
    const [linked] = await local.db
      .select({ messageId: broadcastRecipients.messageId })
      .from(broadcastRecipients)
      .where(eq(broadcastRecipients.id, lease.recipientId));
    if (linked?.messageId !== id) {
      if (linked?.messageId) {
        return {
          id: linked.messageId,
          replayed: true,
          status: "queued",
        } as unknown as Awaited<ReturnType<BroadcastQueue>>;
      }
      throw new Error("Broadcast recipient lease is no longer current.");
    }
    return { id, replayed: false, status: "queued" } as unknown as Awaited<
      ReturnType<BroadcastQueue>
    >;
  }) as BroadcastQueue & { calls: Parameters<BroadcastQueue>[0][] };
  queue.calls = calls;
  return queue;
}

/** Await a promise that must reject and return its error (bun lacks rejects.toSatisfy). */
export async function rejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error("Expected the promise to reject.");
}


function isMutatingBatch(
  statements: Parameters<Database["batch"]>[0],
): boolean {
  return statements.some((statement) => {
    const query = statement as { toSQL?: () => { sql: string } };
    if (typeof query.toSQL !== "function") return true;
    return !/^\s*select\b/i.test(query.toSQL().sql);
  });
}

/**
 * Install a database proxy that runs `before` once, immediately before the next
 * mutating `db.batch(...)`. D1 has no row locks, so this is how tests reproduce
 * a concurrent writer committing between a read-check and the guarded write
 * batch (skipping read-only `SELECT` batches).
 */
export function interleaveBeforeNextBatch(
  local: LocalDatabase,
  before: () => Promise<void>,
): { fired: () => boolean; restore: () => void } {
  let pending = true;
  const proxy = new Proxy(local.db, {
    get(target, property, receiver) {
      if (property === "batch") {
        return async (statements: Parameters<Database["batch"]>[0]) => {
          if (pending && isMutatingBatch(statements)) {
            pending = false;
            await before();
          }
          return target.batch(statements);
        };
      }
      const value = Reflect.get(target, property, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as Database;
  setDatabase(proxy);
  return {
    fired: () => !pending,
    restore: () => setDatabase(local.db),
  };
}

/** Every column of every row, read directly from SQLite, for exact before/after comparisons. */
export function snapshotRows(local: LocalDatabase, query: string, ...params: unknown[]) {
  return local.sqlite.query(query).all(...(params as never[]));
}
