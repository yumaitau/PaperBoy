import { afterEach, beforeEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { installTestDatabase, type LocalDatabase } from "../src/db/local";
import {
  domainDkimKeys,
  domains,
  emailSuppressions,
  events,
  messages,
  orgMembers,
  orgs,
} from "../src/db/schema";
import { AuthorizationError } from "../src/lib/authorization";
import { DomainError } from "../src/lib/domain-core";
import { EmailError } from "../src/lib/email-core";
import { MessageLifecycleError, retryEmail } from "../src/lib/message-lifecycle";
import { OutboundProviderConfigurationError } from "../src/lib/outbound-provider-configuration";
import { postgresWorkerStore } from "../src/lib/postgres-worker-store";
import { interleaveBeforeNextBatch, seedOrgUsers } from "./d1-test-helpers";

let local: LocalDatabase;
const orgId = randomUUID();
const now = new Date("2026-12-26T09:00:00.000Z");
const failedAt = new Date("2026-12-26T08:00:00.000Z");
const admin = { actorUserId: "retry-admin", orgId };
const smtpUrl = process.env.SMTP_URL;

beforeEach(async () => {
  local = installTestDatabase();
  await seedOrgUsers(local, {
    members: [
      { orgId, role: "admin", userId: "retry-admin" },
      { orgId, role: "member", userId: "retry-member" },
    ],
    orgs: [orgId],
  });
});
afterEach(() => {
  local.close();
  if (smtpUrl === undefined) delete process.env.SMTP_URL;
  else process.env.SMTP_URL = smtpUrl;
});

async function failedEmail(values: Partial<typeof messages.$inferInsert> = {}) {
  const id = randomUUID();
  await local.db.insert(messages).values({
    attemptCount: 5,
    bcc: [],
    cc: [],
    createdAt: new Date("2026-12-26T05:00:00.000Z"),
    deliveryMode: "test-sink",
    environment: "test",
    failedAt,
    failureReason: "Retry limit reached after 5 attempts. Provider was down.",
    from: "News <news@example.com>",
    id,
    lastErrorCode: "smtp_unavailable",
    orgId,
    outboundProvider: "test-sink",
    status: "failed",
    subject: "Try again",
    textBody: "Body",
    to: ["Reader <Reader@example.net>"],
    ...values,
  });
  return id;
}

const stored = async (id: string) =>
  (await local.db.select().from(messages).where(eq(messages.id, id)))[0];

const code = (promise: Promise<unknown>) =>
  promise.then(
    () => "resolved",
    (error) =>
      error instanceof MessageLifecycleError ||
      error instanceof EmailError ||
      error instanceof DomainError ||
      error instanceof OutboundProviderConfigurationError
        ? error.code
        : error instanceof AuthorizationError
          ? "forbidden"
          : Promise.reject(error),
  );

test("a failed email is queued again with a fresh set of attempts, and can then be sent", async () => {
  const id = await failedEmail();
  const retried = await retryEmail({ messageId: id, now, principal: admin });
  expect(retried).toMatchObject({
    attemptCount: 0,
    failureReason: null,
    id,
    lastErrorCode: null,
    status: "queued",
  });
  expect(await stored(id)).toMatchObject({ failedAt: null, nextAttemptAt: now, updatedAt: now });
  const recorded = await local.db.select().from(events).where(eq(events.messageId, id));
  expect(recorded.map((event) => [event.type, event.createdAt])).toEqual([["queued", now]]);

  const claimed = await postgresWorkerStore.claim({
    deliveryModes: ["test-sink"],
    leaseExpiresAt: new Date(now.getTime() + 60_000),
    now,
    workerId: "retry-worker",
  });
  expect(claimed).toMatchObject({ attemptCount: 1, id });
});

test("only an email that failed can be sent again", async () => {
  for (const values of [
    { failedAt: null, failureReason: null, lastErrorCode: null, status: "queued" as const },
    { failedAt: null, failureReason: null, lastErrorCode: null, sentAt: failedAt, status: "sent" as const },
    { cancelledAt: failedAt, failedAt: null, failureReason: null, lastErrorCode: null, status: "cancelled" as const },
  ]) {
    const id = await failedEmail(values);
    const before = await stored(id);
    expect(await code(retryEmail({ messageId: id, now, principal: admin }))).toBe("NOT_RETRYABLE");
    expect(await stored(id)).toEqual(before);
  }
});

test("an email is out of reach of members, other organisations, and keys for the other environment", async () => {
  const id = await failedEmail();
  const attempt = (principal: Parameters<typeof retryEmail>[0]["principal"]) =>
    code(retryEmail({ messageId: id, now, principal }));
  expect(await attempt({ ...admin, actorUserId: "retry-member" })).toBe("forbidden");
  expect(await attempt({ ...admin, orgId: randomUUID() })).toBe("MEMBERSHIP_REQUIRED");
  expect(await attempt({ ...admin, environment: "live" })).toBe("MESSAGE_NOT_FOUND");
  expect(await attempt({ ...admin, actorUserId: null })).toBe("MEMBERSHIP_REQUIRED");
  expect((await stored(id)).status).toBe("failed");
  expect(await attempt({ ...admin, environment: "test" })).toBe("resolved");
});

test("nobody who opted out since is emailed, however they were addressed", async () => {
  for (const field of ["to", "cc", "bcc"] as const) {
    const address = `${field}@example.net`;
    const id = await failedEmail({ [field]: [`Someone <${address.toUpperCase()}>`] });
    await local.db.insert(emailSuppressions).values({ email: address, orgId, reason: "unsubscribed" });
    expect(await code(retryEmail({ messageId: id, now, principal: admin }))).toBe("RECIPIENT_SUPPRESSED");
    expect((await stored(id)).status).toBe("failed");
  }
});

test("anything that changes between the check and the write stops the retry", async () => {
  const changes: Record<string, (id: string) => Promise<unknown>> = {
    "another retry": (id) => retryEmail({ messageId: id, now: new Date(now.getTime() - 1), principal: admin }),
    "a lost role": () =>
      local.db.update(orgMembers).set({ role: "member" }).where(eq(orgMembers.userId, "retry-admin")),
    "an unsubscribe": () =>
      local.db.insert(emailSuppressions).values({ email: "reader@example.net", orgId, reason: "unsubscribed" }),
  };
  for (const [name, change] of Object.entries(changes)) {
    const id = await failedEmail();
    const race = interleaveBeforeNextBatch(local, async () => {
      await change(id);
    });
    try {
      expect(await code(retryEmail({ messageId: id, now, principal: admin })), name).toBe("NOT_RETRYABLE");
      expect(race.fired(), name).toBe(true);
    } finally {
      race.restore();
    }
    const queued = await local.db.select().from(events).where(eq(events.messageId, id));
    expect(queued.length, name).toBe(name === "another retry" ? 1 : 0);
    await local.db.update(orgMembers).set({ role: "admin" }).where(eq(orgMembers.userId, "retry-admin"));
  }
});

test("a live email uses the provider and domain in use now", async () => {
  const id = await failedEmail({ deliveryMode: "live", environment: "live", outboundProvider: "aws-ses" });
  delete process.env.SMTP_URL;
  expect(await code(retryEmail({ messageId: id, now, principal: admin }))).toBe("CREDENTIALS_MISSING");
  process.env.SMTP_URL = "smtp://user:secret@smtp.example.com:587";
  expect(await code(retryEmail({ messageId: id, now, principal: admin }))).toBe("DOMAIN_NOT_VERIFIED");

  const domainId = randomUUID();
  await local.db.update(orgs).set({ outboundProvider: "smtp" }).where(eq(orgs.id, orgId));
  await local.db
    .insert(domains)
    .values({ id: domainId, name: "example.com", orgId, status: "verified", verifiedAt: failedAt });
  await local.db.insert(domainDkimKeys).values({
    activatedAt: failedAt,
    dnsStatus: "matched",
    domainId,
    encryptedPrivateKey: "test-only",
    publicKey: "test-only",
    selector: "pb-retry-test",
    status: "active",
  });
  await retryEmail({ messageId: id, now, principal: admin });
  expect(await stored(id)).toMatchObject({ domainId, outboundProvider: "smtp", status: "queued" });
});
