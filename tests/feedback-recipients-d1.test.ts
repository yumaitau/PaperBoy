import { afterEach, beforeEach, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { eq, inArray } from "drizzle-orm";
import { installTestDatabase, type LocalDatabase } from "../src/db/local";
import { emailSuppressions, events, messages } from "../src/db/schema";
import { ingestFeedbackReport } from "../src/lib/feedback";
import { ingestOutboundProviderEvent } from "../src/lib/outbound-provider-events";
import { seedMember, seedOrg } from "./helpers/d1-seed";

let local: LocalDatabase;
beforeEach(() => {
  local = installTestDatabase();
});
afterEach(() => local.close());

type Provider = "smtp" | "aws-ses";
type Kind = "bounce" | "complaint";

async function feedbackInput(
  provider: Provider,
  kind: Kind,
  messageId: string,
  recipient: string,
  providerMessageId: string,
): Promise<{ raw: Buffer } | { payload: unknown; provider: "aws-ses" }> {
  if (provider === "smtp") {
    const fixtureName = kind === "bounce" ? "hard-bounce" : "complaint";
    const fixtureId =
      kind === "bounce"
        ? "11111111-1111-4111-8111-111111111111"
        : "33333333-3333-4333-8333-333333333333";
    const raw = await readFile(
      new URL(`fixtures/feedback/${fixtureName}.eml`, import.meta.url),
      "utf8",
    );
    return {
      raw: Buffer.from(
        raw
          .replaceAll(fixtureId, messageId)
          .replaceAll(`${fixtureName}@example.net`, recipient),
      ),
    };
  }
  const payload = JSON.parse(
    await readFile(
      new URL(`fixtures/providers/aws-ses-sns-${kind}.json`, import.meta.url),
      "utf8",
    ),
  );
  const body = JSON.parse(payload.Message);
  payload.MessageId = crypto.randomUUID();
  body.mail.messageId = providerMessageId;
  body.mail.tags.paperboy_message_id = [messageId];
  const report = kind === "bounce" ? body.bounce : body.complaint;
  report.feedbackId = crypto.randomUUID();
  // Duplicates must not add suppressions, and an address outside the message
  // envelope must never acquire a suppression from this event.
  report[kind === "bounce" ? "bouncedRecipients" : "complainedRecipients"] = [
    recipient,
    recipient,
    "unrelated@example.net",
  ].map((emailAddress) => ({ emailAddress }));
  payload.Message = JSON.stringify(body);
  return { payload, provider: "aws-ses" };
}

// queueEmail's RECIPIENT_SUPPRESSED check belongs to the messages port; the
// suppression rows it reads are asserted directly instead.
for (const provider of ["smtp", "aws-ses"] as const) {
  test(`${provider} feedback suppresses only matching To, CC, and BCC recipients`, async () => {
    const { db } = local;
    const orgId = await seedOrg(db, "Recipient feedback");
    const otherOrgId = await seedOrg(db, "Other recipient feedback");
    const userId = await seedMember(db, [orgId, otherOrgId]);
    const ingest = (input: Record<string, unknown>) =>
      provider === "smtp"
        ? ingestFeedbackReport(
            input as Parameters<typeof ingestFeedbackReport>[0],
          )
        : ingestOutboundProviderEvent(
            input as Parameters<typeof ingestOutboundProviderEvent>[0],
          );
    const expected: { email: string; reason: "bounced" | "complained" }[] = [];
    const messageIds: string[] = [];

    for (const field of ["to", "cc", "bcc"] as const) {
      for (const kind of ["bounce", "complaint"] as const) {
        const messageId = crypto.randomUUID();
        const providerMessageId = `provider-${crypto.randomUUID()}`;
        const recipient = `${kind}-${field}@example.net`;
        const recipients = {
          bcc: [] as string[],
          cc: [] as string[],
          to: ["primary@example.net"],
          [field]: [`Recipient <${recipient.toUpperCase()}>`],
        };
        await db.insert(messages).values({
          deliveryMode: "live",
          environment: "live",
          from: "sender@example.com",
          id: messageId,
          orgId,
          outboundProvider: provider,
          providerMessageId,
          sentAt: new Date(),
          status: "sent",
          subject: "Recipient feedback",
          textBody: "Body",
          ...recipients,
        });
        messageIds.push(messageId);
        const report = await feedbackInput(
          provider,
          kind,
          messageId,
          recipient,
          providerMessageId,
        );
        const input = { actorUserId: userId, orgId, ...report };
        await expect(
          ingest({ ...input, orgId: otherOrgId }),
        ).rejects.toMatchObject({
          code: "NO_MATCHING_MESSAGE",
        });
        if ("raw" in report) {
          await expect(
            ingest({
              ...input,
              raw: Buffer.from(
                report.raw
                  .toString()
                  .replaceAll(recipient, "unrelated@example.net"),
              ),
            }),
          ).rejects.toMatchObject({ code: "NO_MATCHING_MESSAGE" });
        }
        const [first] = (await ingest(input)) as Record<string, unknown>[];
        const [replay] = (await ingest(input)) as Record<string, unknown>[];
        expect(first.messageId).toBe(messageId);
        expect(first.replayed).toBe(false);
        expect(replay.eventId).toBe(first.eventId);
        expect(replay.replayed).toBe(true);
        if (provider === "smtp") {
          expect(first.suppressed).toBe(true);
        } else {
          expect(first.suppressionCount).toBe(1);
          expect(replay.suppressionCount).toBe(1);
        }
        expected.push({
          email: recipient,
          reason: kind === "bounce" ? "bounced" : "complained",
        });
        const [suppression] = await db
          .select({ email: emailSuppressions.email })
          .from(emailSuppressions)
          .where(eq(emailSuppressions.email, recipient));
        expect(suppression?.email).toBe(recipient);
      }
    }
    const suppressions = await db
      .select({
        email: emailSuppressions.email,
        reason: emailSuppressions.reason,
      })
      .from(emailSuppressions)
      .where(eq(emailSuppressions.orgId, orgId));
    const byEmail = (a: { email: string }, b: { email: string }) =>
      a.email.localeCompare(b.email);
    expect(suppressions.sort(byEmail)).toEqual(expected.sort(byEmail));
    expect(
      await db
        .select()
        .from(emailSuppressions)
        .where(eq(emailSuppressions.orgId, otherOrgId)),
    ).toEqual([]);
    const timeline = await db
      .select({ data: events.data, type: events.type })
      .from(events)
      .where(inArray(events.messageId, messageIds));
    expect(timeline).toHaveLength(6);
    expect(timeline.map(({ type }) => type).sort()).toEqual([
      "bounced",
      "bounced",
      "bounced",
      "complained",
      "complained",
      "complained",
    ]);
    expect(JSON.stringify(timeline).includes("@example.net")).toBe(false);
  });
}

test("multi-recipient DSN feedback ingests in constant D1 SELECT count", async () => {
  const { db } = local;
  const orgId = await seedOrg(db, "Bulk DSN feedback");
  const userId = await seedMember(db, [orgId]);
  const messageId = crypto.randomUUID();
  const recipients = ["a@example.net", "b@example.net", "c@example.net", "d@example.net"];

  await db.insert(messages).values({
    bcc: [],
    cc: [],
    deliveryMode: "live",
    environment: "live",
    from: "sender@example.com",
    id: messageId,
    orgId,
    outboundProvider: "smtp",
    sentAt: new Date(),
    status: "sent",
    subject: "Bulk DSN",
    textBody: "Body",
    to: recipients,
  });

  const blocks = recipients
    .map(
      (recipient) =>
        `Final-Recipient: rfc822; ${recipient}\r\nAction: failed\r\nStatus: 5.1.1`,
    )
    .join("\r\n\r\n");
  const raw = Buffer.from(
    [
      'From: MAILER-DAEMON@mx.example.net',
      'To: bounces@example.com',
      'Subject: Delivery Status Notification (Failure)',
      'MIME-Version: 1.0',
      'Content-Type: multipart/report; report-type=delivery-status; boundary="dsn-bulk"',
      '',
      '--dsn-bulk',
      'Content-Type: text/plain',
      '',
      'Delivery failed.',
      '--dsn-bulk',
      'Content-Type: message/delivery-status',
      '',
      `Original-Envelope-Id: ${messageId}`,
      '',
      blocks,
      '--dsn-bulk--',
      '',
    ].join('\r\n'),
  );

  let selectCount = 0;
  const originalSelect = db.select.bind(db);
  db.select = ((...args: Parameters<typeof db.select>) => {
    selectCount += 1;
    return originalSelect(...args);
  }) as typeof db.select;
  let ingested: Awaited<ReturnType<typeof ingestFeedbackReport>>;
  try {
    ingested = await ingestFeedbackReport({ actorUserId: userId, orgId, raw });
  } finally {
    db.select = originalSelect;
  }

  expect(ingested).toHaveLength(4);
  expect(ingested.every((item) => !item.replayed && item.suppressed)).toBe(true);
  // 1 upfront orgMembers check + 1 messages lookup + 1 feedbackIngestions lookup + 1 write-batch TOCTOU membership check regardless of recipient count.
  expect(selectCount).toBe(4);
});
