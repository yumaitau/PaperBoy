import { afterEach, beforeEach, test } from "bun:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { installTestDatabase, type LocalDatabase } from "../src/db/local";
import { domainDkimKeys, domains, messages, orgMembers, orgs, users } from "../src/db/schema";
import { AuthorizationError } from "../src/lib/authorization";
import { queueConsoleTestEmail } from "../src/lib/console-send";
import { DomainError } from "../src/lib/domain-core";
import { queueEmail } from "../src/lib/messages";
import { getMessageDeliveryStatus } from "../src/lib/message-statuses";
import { createSmtpAdapter } from "../src/lib/smtp-adapter";

const smtpUrl = process.env.PAPERBOY_TEST_SMTP_URL;
const mailpitUrl = process.env.PAPERBOY_TEST_MAILPIT_URL;

async function findCapturedMessage(messageId: string): Promise<any> {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const response = await fetch(`${mailpitUrl}/api/v1/messages`, {
      signal: AbortSignal.timeout(5_000),
    });
    assert.equal(response.ok, true);
    const list = (await response.json()) as { messages: any[] };
    const captured = list.messages.find((candidate) => candidate.MessageID === messageId);
    if (captured) return captured;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return null;
}

let local: LocalDatabase;
// queueConsoleTestEmail reads provider configuration from process.env; the
// live SMTP provider must look configured for the domain to authorize.
const previousSmtpUrl = process.env.SMTP_URL;
beforeEach(() => {
  local = installTestDatabase();
  process.env.SMTP_URL = smtpUrl ?? "smtp://user:secret@smtp.console.example:587";
});
afterEach(() => {
  local.close();
  if (previousSmtpUrl === undefined) delete process.env.SMTP_URL;
  else process.env.SMTP_URL = previousSmtpUrl;
});

async function consoleFixture() {
  const { db } = local;
  const orgId = randomUUID();
  const domainId = randomUUID();
  const adminId = `console-admin-${randomUUID()}`;
  const memberId = `console-member-${randomUUID()}`;
  const domainName = `console-${randomUUID()}.example`;
  const recipient = `reader-${randomUUID()}@example.net`;
  const subject = `PaperBoy console proof ${randomUUID()}`;
  const fixedNow = new Date("2026-08-24T05:06:07.000Z");

  await db.insert(orgs).values({ id: orgId, name: "Console send tenant" });
  await db.insert(users).values([
    {
      email: `${randomUUID()}@example.com`,
      id: adminId,
      name: "Console admin",
      timezone: "Australia/Sydney",
    },
    {
      email: `${randomUUID()}@example.com`,
      id: memberId,
      name: "Console member",
      timezone: "UTC",
    },
  ]);
  await db.insert(orgMembers).values([
    { orgId, role: "admin", userId: adminId },
    { orgId, role: "member", userId: memberId },
  ]);
  await db.insert(domains).values({
    id: domainId,
    name: domainName,
    orgId,
    status: "verified",
    verifiedAt: fixedNow,
  });
  await db.insert(domainDkimKeys).values({
    activatedAt: fixedNow,
    dnsStatus: "matched",
    domainId,
    encryptedPrivateKey: "integration-only",
    publicKey: "integration-only",
    selector: "pb-console-test",
    status: "active",
  });

  return { adminId, domainId, domainName, fixedNow, memberId, orgId, recipient, subject };
}

test("admin console send enters the live provider queue, appears in logs, and blocks members", async () => {
  const { db } = local;
  const { adminId, domainName, memberId, orgId, recipient, subject } = await consoleFixture();
  const queued = await queueConsoleTestEmail({
    actorUserId: adminId,
    fromDomain: domainName,
    html: "<p>Console Mailpit proof.</p>",
    orgId,
    subject,
    text: "Console Mailpit proof.",
    to: recipient,
  });

  assert.equal(queued.deliveryMode, "live");
  assert.equal(queued.environment, "live");
  assert.equal(queued.provider, "smtp");
  assert.equal(queued.status, "queued");
  const [stored] = await db
    .select({
      apiKeyId: messages.apiKeyId,
      deliveryMode: messages.deliveryMode,
      environment: messages.environment,
      from: messages.from,
      html: messages.html,
      provider: messages.outboundProvider,
      subject: messages.subject,
      text: messages.textBody,
      to: messages.to,
    })
    .from(messages)
    .where(eq(messages.id, queued.id));
  assert.deepEqual(stored, {
    apiKeyId: null,
    deliveryMode: "live",
    environment: "live",
    from: `PaperBoy <test@${domainName}>`,
    html: "<p>Console Mailpit proof.</p>",
    provider: "smtp",
    subject,
    text: "Console Mailpit proof.",
    to: [recipient],
  });
  assert.equal(
    (
      await getMessageDeliveryStatus({
        actorUserId: adminId,
        environment: "live",
        messageId: queued.id,
        orgId,
      })
    ).id,
    queued.id,
  );

  await assert.rejects(
    () =>
      queueConsoleTestEmail({
        actorUserId: memberId,
        fromDomain: domainName,
        html: "<p>Must not queue.</p>",
        orgId,
        subject: "Blocked member",
        text: "Must not queue.",
        to: recipient,
      }),
    AuthorizationError,
  );
  await assert.rejects(
    () =>
      queueConsoleTestEmail({
        actorUserId: adminId,
        fromDomain: "bad domain> <evil@example.com",
        html: "<p>Invalid domain.</p>",
        orgId,
        subject: "Invalid domain",
        text: "Invalid domain.",
        to: recipient,
      }),
    (error: unknown) =>
      error instanceof DomainError && error.code === "INVALID_DOMAIN",
  );
  assert.equal(
    (
      await db
        .select({ id: messages.id })
        .from(messages)
        .where(eq(messages.orgId, orgId))
    ).length,
    1,
  );

  // Concurrent demotion to member right before the mutating insert batch fails closed.
  let seenBatches = 0;
  let demoted = false;
  const originalBatch = db.batch.bind(db);
  (db as unknown as { batch: typeof db.batch }).batch = (async (
    statements: Parameters<typeof db.batch>[0],
  ) => {
    seenBatches += 1;
    // Batch 1: authorizeSendingDomain, Batch 2: persistQueuedMessage reads, Batch 3: mutating insert.
    if (seenBatches === 3 && !demoted) {
      demoted = true;
      await db
        .update(orgMembers)
        .set({ role: "member" })
        .where(and(eq(orgMembers.orgId, orgId), eq(orgMembers.userId, adminId)));
    }
    return originalBatch(statements);
  }) as unknown as typeof db.batch;
  try {
    await assert.rejects(
      () =>
        queueConsoleTestEmail({
          actorUserId: adminId,
          fromDomain: domainName,
          html: "<p>Demoted mid-flight.</p>",
          orgId,
          subject: "Demoted mid-flight",
          text: "Demoted mid-flight.",
          to: recipient,
        }),
      AuthorizationError,
    );
    assert.equal(demoted, true);
  } finally {
    (db as unknown as { batch: typeof db.batch }).batch = originalBatch;
  }
  assert.equal(
    (
      await db
        .select({ id: messages.id })
        .from(messages)
        .where(eq(messages.orgId, orgId))
    ).length,
    1,
  );

  await assert.rejects(
    () =>
      queueEmail({
        payload: {
          from: `PaperBoy <test@${domainName}>`,
          subject: "Invalid rateLimitNow",
          text: "Hi",
          to: recipient,
        },
        principal: {
          actorUserId: null,
          apiKeyId: null,
          environment: "test",
          orgId,
          scopes: null,
        },
        rateLimitNow: new Date("invalid"),
      }),
    RangeError,
  );
});

test.skipIf(!(smtpUrl && mailpitUrl))("stored console message reaches the real Mailpit SMTP adapter", async () => {
  const { db } = local;
  const { adminId, domainName, fixedNow, orgId, recipient, subject } = await consoleFixture();
  const queued = await queueConsoleTestEmail({
    actorUserId: adminId,
    fromDomain: domainName,
    html: "<p>Console Mailpit proof.</p>",
    orgId,
    subject,
    text: "Console Mailpit proof.",
    to: recipient,
  });
  const [stored] = await db
    .select({
      from: messages.from,
      html: messages.html,
      provider: messages.outboundProvider,
      subject: messages.subject,
      text: messages.textBody,
      to: messages.to,
    })
    .from(messages)
    .where(eq(messages.id, queued.id));
    const adapter: any = createSmtpAdapter({
      environment: {
        SMTP_TLS_MODE: "disabled",
        SMTP_URL: smtpUrl,
      },
      now: () => fixedNow,
    });
    try {
      await adapter.verify();
      await adapter.send({
        attemptCount: 1,
        attachments: [],
        deliveryMode: queued.deliveryMode,
        environment: queued.environment,
        from: stored.from,
        html: stored.html,
        id: queued.id,
        orgId,
        provider: stored.provider,
        subject: stored.subject,
        text: stored.text,
        to: stored.to,
      });
      const captured = await findCapturedMessage(
        `${queued.id}@${domainName}`,
      );
      assert.ok(captured);
      assert.equal(captured.Subject, subject);
      assert.deepEqual(captured.From, {
        Address: `test@${domainName}`,
        Name: "PaperBoy",
      });
      assert.deepEqual(captured.To, [
        { Address: recipient, Name: "" },
      ]);
      const response = await fetch(
        `${mailpitUrl}/api/v1/message/${captured.ID}`,
        { signal: AbortSignal.timeout(5_000) },
      );
      assert.equal(response.ok, true);
      const message: any = await response.json();
      assert.equal(message.HTML, "<p>Console Mailpit proof.</p>");
      assert.equal(message.Text, "Console Mailpit proof.");
    } finally {
      adapter.close();
    }
});
