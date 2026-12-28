import { and, asc, eq, lt, sql } from "drizzle-orm";
import { db } from "@/db";
import {
  messages,
  receivedEmailAttachments,
  receivedEmails,
  webhookDeliveries,
} from "@/db/schema";
import { attachmentStore } from "@/lib/attachment-storage";
import { jsonValues } from "@/lib/d1-bulk";
import { d1JobHeartbeatStore } from "@/lib/job-heartbeat";

export const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Days to keep something, or null to keep it forever. That is the default, and
 * also the answer to a setting that cannot be read as a whole number of days: a
 * typo must not delete anything.
 */
export function retentionDays(
  variable: string,
  kept: string,
  environment: Readonly<Record<string, string | undefined>> = process.env,
): number | null {
  const raw = environment[variable];
  if (!raw) return null;
  const days = /^[1-9]\d{0,3}$/.test(raw) ? Number(raw) : null;
  if (days === null) console.error(`${variable} must be 1-9999; keeping all ${kept}.`);
  return days;
}

/** Emails cleared per cron run, so catching up never holds up sending. */
const CONTENT_BATCH = 500;
const CONTENT_POSITION_KEY = "paperboy:email-content-retention";
/** Present until it is time to begin again from the oldest email. */
const CONTENT_LAP_KEY = "paperboy:email-content-retention-lap";
const LAP_SECONDS = 7 * 24 * 60 * 60;
const TEN_YEARS_SECONDS = 10 * 365 * 24 * 60 * 60;

/**
 * Remove the bodies of one batch of emails older than the retention setting. D1
 * holds at most 10 GB, nearly all of it bodies, and refuses every write once it
 * is full. Everything else about the email stays, as does the body of one that
 * failed, which can still be sent again.
 *
 * Each run continues from where the last one stopped, so the history is not read
 * over and over. An email still waiting when its turn comes, or not yet long
 * enough finished, keeps its body until the next round, a week later.
 */
export async function clearExpiredEmailContent(input: {
  environment?: Readonly<Record<string, string | undefined>>;
  now?: Date;
} = {}): Promise<number> {
  const days = retentionDays(
    "PAPERBOY_EMAIL_CONTENT_RETENTION_DAYS",
    "email content",
    input.environment,
  );
  if (days === null) return 0;
  const cutoff = new Date((input.now ?? new Date()).getTime() - days * DAY_MS);

  const position = await d1JobHeartbeatStore.get(CONTENT_POSITION_KEY);
  const [lastCreatedAt, lastId] = position?.split(" ") ?? [];
  const expired = await db
    .select({ createdAt: messages.createdAt, id: messages.id })
    .from(messages)
    .where(
      and(
        lt(messages.createdAt, cutoff),
        lastId
          ? sql`(${messages.createdAt}, ${messages.id}) > (${Number(lastCreatedAt)}, ${lastId})`
          : undefined,
      ),
    )
    .orderBy(asc(messages.createdAt), asc(messages.id))
    .limit(CONTENT_BATCH);
  const last = expired.at(-1);
  if (!position) await d1JobHeartbeatStore.set(CONTENT_LAP_KEY, "1", LAP_SECONDS);
  if (!last) {
    if (position && !(await d1JobHeartbeatStore.get(CONTENT_LAP_KEY))) {
      await d1JobHeartbeatStore.set(CONTENT_LAP_KEY, "1", LAP_SECONDS);
      await d1JobHeartbeatStore.set(CONTENT_POSITION_KEY, "0 0", TEN_YEARS_SECONDS);
    }
    return 0;
  }

  // The table requires a body, and no email is accepted with only an empty text,
  // so that marks a cleared one. Raw SQL leaves `updated_at` as it was.
  const cleared = await db.all<{ id: string }>(sql`
    update ${messages} set html = null, text = ''
    where id in ${jsonValues(expired.map(({ id }) => id))}
      and status in ('sent', 'cancelled')
      and coalesce(sent_at, cancelled_at, created_at) < ${cutoff.getTime()}
      and (html is not null or text <> '')
    returning id
  `);
  await d1JobHeartbeatStore.set(
    CONTENT_POSITION_KEY,
    `${last.createdAt.getTime()} ${last.id}`,
    TEN_YEARS_SECONDS,
  );
  return cleared.length;
}

/** Webhook records removed per cron run. An email often has three or four. */
const WEBHOOK_RECORD_BATCH = 2_000;

/**
 * Remove records of webhook events that were accepted, or failed for good, longer
 * ago than the retention setting. With bodies gone they are most of what an email
 * still takes up. The events themselves stay with the email, and one still being
 * tried is never touched.
 */
export async function deleteExpiredWebhookRecords(input: {
  environment?: Readonly<Record<string, string | undefined>>;
  now?: Date;
} = {}): Promise<void> {
  const days = retentionDays(
    "PAPERBOY_WEBHOOK_LOG_RETENTION_DAYS",
    "webhook records",
    input.environment,
  );
  if (days === null) return;
  const cutoff = (input.now ?? new Date()).getTime() - days * DAY_MS;
  // `next_attempt_at` is when the last attempt was due, and it is indexed. One can
  // have been made much later, if the webhook was off in between.
  await db.run(sql`
    delete from ${webhookDeliveries} where id in (
      select id from ${webhookDeliveries}
      where status in ('delivered', 'failed') and next_attempt_at < ${cutoff}
        and coalesce(delivered_at, failed_at, next_attempt_at) < ${cutoff}
      limit ${WEBHOOK_RECORD_BATCH}
    )
  `);
}

/** Received emails and attachments deleted per cron run. */
const RECEIVED_BATCH = 50;
const RECEIVED_ATTACHMENT_BATCH = 300;

/**
 * Delete received emails older than the retention setting, with their attachments
 * and webhook records. Anybody can send mail in, and each email can take nearly
 * two megabytes, so an address that attracts a lot of it can fill the database.
 */
export async function deleteExpiredReceivedEmails(input: {
  environment?: Readonly<Record<string, string | undefined>>;
  now?: Date;
} = {}): Promise<number> {
  const days = retentionDays(
    "PAPERBOY_RECEIVED_EMAIL_RETENTION_DAYS",
    "received emails",
    input.environment,
  );
  if (days === null) return 0;
  const cutoff = new Date((input.now ?? new Date()).getTime() - days * DAY_MS);

  // Rows are numbered as they are added, so the oldest are found without an index.
  const oldest = await db
    .select({ createdAt: receivedEmails.createdAt, id: receivedEmails.id })
    .from(receivedEmails)
    .orderBy(sql`rowid`)
    .limit(RECEIVED_BATCH);
  let attachments = 0;
  let deleted = 0;
  for (const { createdAt, id } of oldest) {
    if (attachments >= RECEIVED_ATTACHMENT_BATCH) break;
    if (createdAt >= cutoff) continue;
    const files = await db
      .select({ storageKey: receivedEmailAttachments.storageKey })
      .from(receivedEmailAttachments)
      .where(eq(receivedEmailAttachments.receivedEmailId, id));
    // The files first: once the email is gone, nothing says where they are.
    await Promise.all(files.map(({ storageKey }) => attachmentStore.delete(storageKey)));
    await db.delete(receivedEmails).where(eq(receivedEmails.id, id));
    attachments += files.length;
    deleted += 1;
  }
  return deleted;
}
