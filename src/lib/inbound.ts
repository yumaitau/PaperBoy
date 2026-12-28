import { and, asc, count, desc, eq, gt, inArray, isNull, or, sql, type SQL } from "drizzle-orm";
import { db } from "@/db";
import {
  attachmentStorageKey,
  attachmentStore as configuredAttachmentStore,
  verifyStoredAttachment,
  type AttachmentStore,
} from "@/lib/attachment-storage";
import {
  apiKeys,
  domainDkimKeys,
  domains,
  orgMembers,
  orgs,
  receivedEmailAttachments,
  receivedEmails,
  webhookDeliveries,
  webhookEndpoints,
} from "@/db/schema";
import type { ApiKeyPrincipal } from "@/lib/api-key-auth";
import {
  AuthorizationError,
  isOrgRole,
  requirePermission,
  rolesWithPermission,
  type OrgPermission,
} from "@/lib/authorization";
import { DomainError } from "@/lib/domain-core";
import { jsonValues } from "@/lib/d1-bulk";
import { authorizeSendingDomain } from "@/lib/domains";
import { EmailError } from "@/lib/email-core";
import { MessageStatusError } from "@/lib/message-status-core";
import {
  inboundRecipientDomains,
  inboundSinkholeReasonFromPayload,
  parseInboundEmailInput,
  type DiscardedInboundEmail,
} from "@/lib/inbound-core";
import { requestPendingWebhook } from "@/lib/job-queue";
import { OutcomeUnknownError, writtenAfterAll } from "@/lib/lost-answer";
import { withoutInvitationLinks } from "@/lib/organization-invite-content";
import { OutboundProviderConfigurationError } from "@/lib/outbound-provider-configuration";
import { isPostgresErrorCode } from "@/lib/postgres-errors";
import { containsInsensitive } from "@/lib/postgres-search";
import { receivedEmailWebhookBody } from "@/lib/webhook-core";

const INBOUND_INGEST_ROLES = rolesWithPermission("feedback.ingest");

function inboundActorMembershipQuery(input: {
  actorUserId: string;
  orgId: string;
}) {
  return db
    .select({ role: orgMembers.role })
    .from(orgMembers)
    .where(
      and(
        eq(orgMembers.orgId, input.orgId),
        eq(orgMembers.userId, input.actorUserId),
      ),
    )
    .limit(1);
}

function assertInboundActor(
  membership: { role: string } | undefined,
  permission: OrgPermission,
): void {
  if (!membership || !isOrgRole(membership.role)) {
    throw new AuthorizationError(permission);
  }
  requirePermission(membership.role, permission);
}

/** Received-mail API calls act for the key's creator, like every other key route. */
export async function requireInboundActor(
  principal: Pick<ApiKeyPrincipal, "actorUserId" | "orgId">,
  permission: OrgPermission,
): Promise<void> {
  if (!principal.actorUserId) throw new AuthorizationError(permission);
  const [membership] = await inboundActorMembershipQuery({
    actorUserId: principal.actorUserId,
    orgId: principal.orgId,
  });
  assertInboundActor(membership, permission);
}

export type ReceivedEmailRecord = {
  bcc: string[];
  cc: string[];
  createdAt: Date;
  environment: "live" | "test";
  from: string;
  html: string | null;
  id: string;
  messageId: string | null;
  replayed: boolean;
  replyTo: string[];
  subject: string;
  text: string | null;
  to: string[];
};

export type { DiscardedInboundEmail };

function isUniqueViolation(error: unknown): boolean {
  return isPostgresErrorCode(error, "23505");
}

function recordFromRow(
  row: typeof receivedEmails.$inferSelect,
  replayed = false,
): ReceivedEmailRecord {
  return {
    bcc: row.bcc,
    cc: row.cc,
    createdAt: row.createdAt,
    environment: row.environment === "live" ? "live" : "test",
    from: row.from,
    html: row.html,
    id: row.id,
    messageId: row.rfc822MessageId,
    replayed,
    replyTo: row.replyTo,
    subject: row.subject,
    text: row.textBody,
    to: row.to,
  };
}

async function findExistingReceivedEmail(input: {
  contentSha256: string;
  environment: "live" | "test";
  orgId: string;
  rfc822MessageId: string | null;
}) {
  const matchPredicate = input.rfc822MessageId
    ? or(
        eq(receivedEmails.contentSha256, input.contentSha256),
        eq(receivedEmails.rfc822MessageId, input.rfc822MessageId),
      )
    : eq(receivedEmails.contentSha256, input.contentSha256);

  const rows = await db
    .select()
    .from(receivedEmails)
    .where(
      and(
        eq(receivedEmails.orgId, input.orgId),
        eq(receivedEmails.environment, input.environment),
        matchPredicate,
      ),
    )
    .limit(2);

  return (
    rows.find((row) => row.contentSha256 === input.contentSha256) ??
    rows[0] ??
    null
  );
}

/** A scanner may send each scan with the same words, and only the file differs. */
/** Mail servers give up on an email after about five days. */
const REDELIVERY_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * The latest from this sender that were stored without their Message-ID, because
 * another email had it already. One of them may be the one that comes again.
 */
function receivedWithoutMessageId(input: {
  email: { from: string; subject: string };
  environment: "live" | "test";
  orgId: string;
}) {
  return db
    .select()
    .from(receivedEmails)
    .where(
      and(
        eq(receivedEmails.orgId, input.orgId),
        eq(receivedEmails.environment, input.environment),
        gt(receivedEmails.createdAt, new Date(Date.now() - REDELIVERY_MS)),
        isNull(receivedEmails.rfc822MessageId),
        eq(receivedEmails.from, input.email.from),
        eq(receivedEmails.subject, input.email.subject),
      ),
    )
    .orderBy(desc(receivedEmails.createdAt))
    .limit(10);
}

async function hasSameAttachments(
  receivedEmailId: string,
  attachments: readonly { contentSha256: string }[],
): Promise<boolean> {
  const stored = await db
    .select({ contentSha256: receivedEmailAttachments.contentSha256 })
    .from(receivedEmailAttachments)
    .where(eq(receivedEmailAttachments.receivedEmailId, receivedEmailId))
    .orderBy(asc(receivedEmailAttachments.position));
  return (
    stored.length === attachments.length &&
    stored.every(({ contentSha256 }, index) => contentSha256 === attachments[index]!.contentSha256)
  );
}

async function authorizeInboundRecipient(input: {
  environment: ApiKeyPrincipal["environment"];
  orgId: string;
  to: string[];
}): Promise<{ domainId: string | null }> {
  const recipientDomains = inboundRecipientDomains(input.to);
  if (recipientDomains.length === 0) {
    throw new DomainError("INVALID_DOMAIN");
  }

  if (input.environment === "live") {
    // Owning the domain is enough to receive for it. The rules for sending come
    // second: they also need a working provider, and mail must not bounce
    // because someone is replacing its credentials.
    const [owned] = await db
      .select({ domainId: domains.id })
      .from(domains)
      .innerJoin(
        domainDkimKeys,
        and(eq(domainDkimKeys.domainId, domains.id), eq(domainDkimKeys.status, "active")),
      )
      .where(
        and(
          eq(domains.orgId, input.orgId),
          eq(domains.status, "verified"),
          sql`${domains.name} in ${jsonValues(recipientDomains)}`,
        ),
      )
      .limit(1);
    if (owned) return owned;
  }

  let refusal: unknown = new DomainError("DOMAIN_NOT_VERIFIED");
  let undecided: unknown;
  for (const domain of recipientDomains) {
    try {
      return await authorizeSendingDomain({
        environment: input.environment,
        fromDomain: domain,
        orgId: input.orgId,
      });
    } catch (error) {
      if (isInboundRefusal(error)) refusal = error;
      else undecided = error;
    }
  }

  throw undecided ?? refusal;
}

/**
 * True when an error means "this organisation does not receive for the domain".
 * Anything else, such as a D1 or provider outage, means "could not tell".
 */
function isInboundRefusal(error: unknown): boolean {
  return (
    error instanceof DomainError ||
    (error instanceof OutboundProviderConfigurationError &&
      error.code !== "CONNECTION_FAILED")
  );
}

type BatchStatement = Parameters<typeof db.batch>[0][number];

/**
 * Build the statement that fans an `email.received` webhook out to every
 * enabled endpoint of the organisation. INSERT ... SELECT reads the endpoint
 * set inside the caller's atomic batch, and it only writes when the received
 * email row exists, so a deduplicated (conflicting) insert writes nothing.
 * Delivery IDs are generated in SQL (UUID v4 form) and read back afterwards.
 */
function receivedEmailWebhookStatement(input: {
  email: ReceivedEmailRecord;
  orgId: string;
}): BatchStatement {
  const body = receivedEmailWebhookBody({
    createdAt: input.email.createdAt,
    environment: input.email.environment,
    from: input.email.from,
    messageId: input.email.messageId,
    receivedEmailId: input.email.id,
    subject: input.email.subject,
    to: input.email.to,
  });
  const at = input.email.createdAt.getTime();
  return db.run(sql`
    insert into ${webhookDeliveries}
      (id, org_id, endpoint_id, received_email_id, url, encrypted_secret, body,
       status, attempt_count, next_attempt_at, created_at, updated_at)
    select lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' ||
             substr(hex(randomblob(2)), 2) || '-' ||
             substr('89ab', 1 + (random() & 3), 1) ||
             substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6))),
           ${webhookEndpoints.orgId}, ${webhookEndpoints.id}, ${input.email.id},
           ${webhookEndpoints.url}, ${webhookEndpoints.encryptedSecret}, ${body},
           'queued', 0, ${at}, ${at}, ${at}
    from ${webhookEndpoints}
    where ${webhookEndpoints.orgId} = ${input.orgId}
      and ${webhookEndpoints.enabled} = 1
      and exists (select 1 from ${receivedEmails} where ${receivedEmails.id} = ${input.email.id})
    on conflict (received_email_id, endpoint_id) where received_email_id is not null do nothing
  `);
}

const MAX_INBOUND_RECIPIENT_DOMAINS = 100;

/**
 * The one live organisation that receives mail for these recipients, or null
 * when none or several do. Throws if no owner was found but some check could not
 * be completed, so the caller asks the sender to retry instead of bouncing mail
 * that may well have an owner.
 */
export async function findLiveOrgForInboundRecipients(
  to: string[],
): Promise<string | null> {
  const recipientDomains = inboundRecipientDomains(to);
  if (
    recipientDomains.length === 0 ||
    recipientDomains.length > MAX_INBOUND_RECIPIENT_DOMAINS
  ) {
    return null;
  }

  const domainOwners = await db
    .select({
      name: domains.name,
      orgId: domains.orgId,
      status: domains.status,
      verifiedAt: domains.verifiedAt,
    })
    .from(domains)
    .where(sql`${domains.name} in ${jsonValues(recipientDomains)}`);

  const checkedOrgIds = new Set<string>();
  const matches: string[] = [];
  let undecided: unknown;

  async function checkOrganization(orgId: string): Promise<boolean> {
    if (checkedOrgIds.has(orgId)) return true;
    checkedOrgIds.add(orgId);
    try {
      await authorizeInboundRecipient({
        environment: "live",
        orgId,
        to,
      });
      matches.push(orgId);
    } catch (error) {
      if (!isInboundRefusal(error)) undecided = error;
      return true;
    }

    return matches.length <= 1;
  }

  // Anybody can add the name of a domain. Whoever has proven in its DNS that it
  // is theirs gets its mail, whatever others have added.
  const proven = domainOwners.filter(({ status }) => status === "verified");
  for (const { orgId } of proven) await checkOrganization(orgId);
  if (matches.length === 1) return matches[0];
  if (matches.length > 1) {
    // A domain may have changed hands since. Its records can only be put there by
    // whoever has it, so the last to prove it gets the mail.
    const latest = new Set(
      recipientDomains.map((name) => {
        const [first, second] = proven
          .filter((owner) => owner.name === name && matches.includes(owner.orgId))
          .map(({ orgId, verifiedAt }) => ({ orgId, at: verifiedAt?.getTime() ?? 0 }))
          .sort((a, b) => b.at - a.at);
        return first && first.at !== second?.at ? first.orgId : null;
      }),
    );
    return latest.size === 1 ? [...latest][0]! : null;
  }

  for (const owner of domainOwners) {
    if (!(await checkOrganization(owner.orgId))) {
      return null;
    }
  }

  if (matches.length === 0) {
    // Orgs whose default provider owns sender identity (SES identities or
    // Cloudflare Email Sending onboarded domains) may receive for domains that
    // have no PaperBoy domain row; authorizeInboundRecipient checks each.
    const providerManagedOrganizations = await db
      .select({ id: orgs.id })
      .from(orgs)
      .where(inArray(orgs.outboundProvider, ["aws-ses", "cloudflare-email"]));

    for (const organization of providerManagedOrganizations) {
      if (!(await checkOrganization(organization.id))) {
        return null;
      }
    }
  }

  if (matches.length === 0 && undecided) throw undecided;
  return matches[0] ?? null;
}

export async function receiveInboundEmail(input: {
  attachmentStore?: AttachmentStore;
  /** Transport-owned recipients; never read this from the public API payload. */
  envelopeRecipients?: string[];
  payload: unknown;
  principal: Pick<ApiKeyPrincipal, "environment" | "orgId"> & {
    actorUserId?: string | null;
    apiKeyId?: string | null;
  };
  /** Other mail with the same Message-ID has arrived, and there can be one. */
  withoutMessageId?: boolean;
}): Promise<ReceivedEmailRecord | DiscardedInboundEmail> {
  const discarded = inboundSinkholeReasonFromPayload(input.payload);
  if (discarded) {
    return { discarded: true, reason: discarded };
  }
  if (input.principal.actorUserId !== undefined && !input.principal.actorUserId) {
    throw new AuthorizationError("feedback.ingest");
  }

  const parsed = await parseInboundEmailInput(input.payload, input.envelopeRecipients);
  const email = {
    ...parsed,
    html: withoutInvitationLinks(parsed.html),
    rfc822MessageId: input.withoutMessageId ? null : parsed.rfc822MessageId,
    text: withoutInvitationLinks(parsed.text),
  };
  const domain = await authorizeInboundRecipient({
    environment: input.principal.environment,
    orgId: input.principal.orgId,
    to: input.envelopeRecipients ?? email.to,
  });

  const attachmentStore = input.attachmentStore ?? configuredAttachmentStore;
  const storedKeys: string[] = [];
  const receivedEmailId = crypto.randomUUID();

  try {
    const uploadResults = await Promise.allSettled(
      email.attachments.map(async (attachment, position) => {
        const attachmentId = crypto.randomUUID();
        const storageKey = attachmentStorageKey({
          attachmentId,
          messageId: receivedEmailId,
          orgId: input.principal.orgId,
        });

        // First, as an upload that fails can have been stored all the same.
        storedKeys.push(storageKey);
        await attachmentStore.put({
          content: attachment.content,
          storageKey,
        });
        return {
          attachment,
          attachmentId,
          position,
          storageKey,
        };
      }),
    );
    const failedUpload = uploadResults.find(
      (result): result is PromiseRejectedResult => result.status === "rejected",
    );
    if (failedUpload) {
      throw failedUpload.reason;
    }
    const preparedAttachments = uploadResults.map(
      (result) =>
        (
          result as PromiseFulfilledResult<{
            attachment: (typeof email.attachments)[number];
            attachmentId: string;
            position: number;
            storageKey: string;
          }>
        ).value,
    );

    // D1 has no interactive transactions: the received email, its attachment
    // rows, the webhook outbox rows, and the delivery-ID readback commit
    // together in one batch. IDs are generated in JS. A unique conflict on the
    // dedup indexes aborts the whole batch and is answered with the existing
    // record below.
    const createdAt = new Date();
    const record: ReceivedEmailRecord = {
      bcc: email.bcc,
      cc: email.cc,
      createdAt,
      environment: input.principal.environment === "live" ? "live" : "test",
      from: email.from,
      html: email.html,
      id: receivedEmailId,
      messageId: email.rfc822MessageId,
      replayed: false,
      replyTo: email.replyTo,
      subject: email.subject,
      text: email.text,
      to: email.to,
    };
    const hasActorContext = input.principal.actorUserId !== undefined;
    const actorUserId = input.principal.actorUserId ?? null;
    const apiKeyId = input.principal.apiKeyId ?? null;
    const actorGuard = hasActorContext
      ? actorUserId
        ? and(
            sql`exists (select 1 from ${orgMembers}
              where ${orgMembers.orgId} = ${input.principal.orgId}
                and ${orgMembers.userId} = ${actorUserId}
                and ${inArray(orgMembers.role, INBOUND_INGEST_ROLES)})`,
            apiKeyId
              ? sql`exists (select 1 from ${apiKeys}
                  where ${apiKeys.id} = ${apiKeyId}
                    and ${apiKeys.orgId} = ${input.principal.orgId}
                    and ${apiKeys.revokedAt} is null
                    and ${apiKeys.deletedAt} is null
                    and (${apiKeys.expiresAt} is null or ${apiKeys.expiresAt} > ${createdAt.getTime()}))`
              : undefined,
          )
        : sql`0`
      : undefined;
    const receivedEmailExists = sql`exists (select 1 from ${receivedEmails} where ${receivedEmails.id} = ${receivedEmailId})`;
    const writeStatements: BatchStatement[] = [];
    if (hasActorContext && actorUserId) {
      writeStatements.push(
        db
          .select({ role: orgMembers.role })
          .from(orgMembers)
          .where(
            and(
              eq(orgMembers.orgId, input.principal.orgId),
              eq(orgMembers.userId, actorUserId),
            ),
          )
          .limit(1),
      );
      if (apiKeyId) {
        writeStatements.push(
          db
            .select({
              deletedAt: apiKeys.deletedAt,
              expiresAt: apiKeys.expiresAt,
              revokedAt: apiKeys.revokedAt,
            })
            .from(apiKeys)
            .where(
              and(
                eq(apiKeys.id, apiKeyId),
                eq(apiKeys.orgId, input.principal.orgId),
              ),
            )
            .limit(1),
        );
      }
    }
    if (actorGuard) {
      writeStatements.push(
        db.run(sql`
          insert into ${receivedEmails}
            (id, org_id, domain_id, api_key_id, environment, "from", "to", cc, bcc, reply_to,
             subject, html, text, rfc822_message_id, content_sha256, created_at, updated_at)
          select ${receivedEmailId}, ${input.principal.orgId}, ${domain.domainId},
            ${apiKeyId}, ${input.principal.environment}, ${email.from},
            ${JSON.stringify(email.to)}, ${JSON.stringify(email.cc)}, ${JSON.stringify(email.bcc)},
            ${JSON.stringify(email.replyTo)},
            ${email.subject}, ${email.html}, ${email.text},
            ${email.rfc822MessageId}, ${email.contentSha256},
            ${createdAt.getTime()}, ${createdAt.getTime()}
          from (select 1)
          where ${actorGuard}
        `),
        ...preparedAttachments.map(
          ({ attachment, attachmentId, position, storageKey }) =>
            db.run(sql`
              insert into ${receivedEmailAttachments}
                (id, received_email_id, position, filename, content_type, content_id,
                 byte_size, content_sha256, storage_key, created_at)
              select ${attachmentId}, ${receivedEmailId}, ${position},
                ${attachment.filename}, ${attachment.contentType}, ${attachment.contentId},
                ${attachment.size}, ${attachment.contentSha256}, ${storageKey},
                ${createdAt.getTime()}
              from (select 1)
              where ${receivedEmailExists}
            `),
        ),
      );
    } else {
      writeStatements.push(
        db.insert(receivedEmails).values({
          apiKeyId,
          domainId: domain.domainId,
          environment: input.principal.environment,
          from: email.from,
          html: email.html,
          id: receivedEmailId,
          orgId: input.principal.orgId,
          rfc822MessageId: email.rfc822MessageId,
          contentSha256: email.contentSha256,
          subject: email.subject,
          textBody: email.text,
          to: email.to,
          cc: email.cc,
          bcc: email.bcc,
          replyTo: email.replyTo,
          createdAt,
          updatedAt: createdAt,
        }),
        ...preparedAttachments.map(
          ({ attachment, attachmentId, position, storageKey }) =>
            db.insert(receivedEmailAttachments).values({
              byteSize: attachment.size,
              contentId: attachment.contentId,
              contentSha256: attachment.contentSha256,
              contentType: attachment.contentType,
              createdAt,
              filename: attachment.filename,
              id: attachmentId,
              position,
              receivedEmailId,
              storageKey,
            }),
        ),
      );
    }
    writeStatements.push(
      receivedEmailWebhookStatement({ email: record, orgId: input.principal.orgId }),
      db
        .select({ id: webhookDeliveries.id })
        .from(webhookDeliveries)
        .where(eq(webhookDeliveries.receivedEmailId, receivedEmailId)),
    );
    let batchResults: unknown[];
    try {
      batchResults = await db.batch(writeStatements as [BatchStatement, ...BatchStatement[]]);
    } catch (error) {
      await writtenAfterAll(error, () =>
        db
          .select({ id: receivedEmails.id })
          .from(receivedEmails)
          .where(eq(receivedEmails.id, receivedEmailId)),
      );
      // It was stored, so whoever asked was allowed to. The cron sends its webhooks.
      return record;
    }

    if (hasActorContext) {
      if (!actorUserId) {
        throw new AuthorizationError("feedback.ingest");
      }
      const [writeMembership] = batchResults[0] as Array<{ role: string }>;
      if (!writeMembership || !isOrgRole(writeMembership.role)) {
        throw new AuthorizationError("feedback.ingest");
      }
      requirePermission(writeMembership.role, "feedback.ingest");
      if (apiKeyId) {
        const [key] = batchResults[1] as Array<{
          deletedAt: Date | null;
          expiresAt: Date | null;
          revokedAt: Date | null;
        }>;
        if (
          !key ||
          key.revokedAt !== null ||
          key.deletedAt !== null ||
          (key.expiresAt !== null && key.expiresAt <= createdAt)
        ) {
          throw new AuthorizationError("feedback.ingest");
        }
      }
    }

    const deliveries = batchResults[batchResults.length - 1] as Array<{
      id: string;
    }>;
    const created = { deliveryIds: deliveries.map((row) => row.id), email: record };

    // Dispatch only after email, attachments and the webhook outbox commit.
    // A queue outage is recoverable by the cron reconcile. On Workers the
    // dispatch outlives the response via waitUntil and is tracked by flushJobDispatches.
    for (const deliveryId of created.deliveryIds) {
      requestPendingWebhook(deliveryId);
    }
    return created.email;
  } catch (error) {
    // An email that may have been stored keeps its attachments.
    if (error instanceof OutcomeUnknownError) throw error;
    await Promise.allSettled(
      storedKeys.map((storageKey) => attachmentStore.delete(storageKey)),
    );

    if (isUniqueViolation(error)) {
      const existing = await findExistingReceivedEmail({
        contentSha256: email.contentSha256,
        environment: input.principal.environment,
        orgId: input.principal.orgId,
        rfc822MessageId: email.rfc822MessageId,
      });
      if (existing?.contentSha256 === email.contentSha256) return recordFromRow(existing, true);
      // A Message-ID ought to be unique, but some senders repeat one, and anybody
      // can use somebody else's. Only the same email counts as a repeat.
      if (existing && email.rfc822MessageId) {
        const stored = [
          existing,
          ...(await receivedWithoutMessageId({
            email,
            environment: input.principal.environment,
            orgId: input.principal.orgId,
          })),
        ];
        for (const row of stored) {
          if (
            row.from === email.from &&
            row.subject === email.subject &&
            row.html === email.html &&
            row.textBody === email.text &&
            (await hasSameAttachments(row.id, email.attachments))
          ) {
            return recordFromRow(row, true);
          }
        }
        return receiveInboundEmail({ ...input, withoutMessageId: true });
      }
    }
    throw error;
  }
}

/** A received email without its body, for lists. */
export type ReceivedEmailSummary = {
  attachmentCount: number;
  cc: string[];
  createdAt: Date;
  from: string;
  id: string;
  messageId: string | null;
  replyTo: string[];
  subject: string;
  to: string[];
};

const receivedSummarySelection = {
  attachmentCount: sql<number>`(select count(*) from ${receivedEmailAttachments}
    where ${receivedEmailAttachments.receivedEmailId} = ${sql.raw('"received_emails"."id"')})`.as(
    "attachment_count",
  ),
  cc: receivedEmails.cc,
  createdAt: receivedEmails.createdAt,
  from: receivedEmails.from,
  id: receivedEmails.id,
  messageId: receivedEmails.rfc822MessageId,
  replyTo: receivedEmails.replyTo,
  subject: receivedEmails.subject,
  to: receivedEmails.to,
};

export const MAX_RECEIVED_EMAIL_LIST_LIMIT = 100;

/** Received mail, newest first, for one environment. */
export async function listReceivedEmails(input: {
  actorUserId: string | null;
  /** The ID of the last email already received from this list. */
  after?: string;
  environment: "live" | "test";
  limit?: number;
  orgId: string;
}): Promise<ReceivedEmailSummary[]> {
  if (!input.actorUserId) throw new AuthorizationError("messages.read");
  const actor = { actorUserId: input.actorUserId, orgId: input.orgId };
  const limit = input.limit ?? 20;
  if (!(Number.isInteger(limit) && limit >= 1 && limit <= MAX_RECEIVED_EMAIL_LIST_LIMIT)) {
    await requireInboundActor(actor, "messages.read");
    throw new EmailError("VALIDATION_ERROR", [
      {
        field: "limit",
        message: `Must be a whole number from 1 to ${MAX_RECEIVED_EMAIL_LIST_LIMIT}.`,
      },
    ]);
  }

  const inScope = and(
    eq(receivedEmails.orgId, input.orgId),
    eq(receivedEmails.environment, input.environment),
  );
  let start: SQL | undefined;
  if (input.after) {
    const [[membership], [last]] = await db.batch([
      inboundActorMembershipQuery(actor),
      db
        .select({ createdAt: receivedEmails.createdAt, id: receivedEmails.id })
        .from(receivedEmails)
        .where(and(eq(receivedEmails.id, input.after), inScope))
        .limit(1),
    ]);
    assertInboundActor(membership, "messages.read");
    if (!last) {
      throw new EmailError("VALIDATION_ERROR", [
        { field: "after", message: "Use the ID of the last received email you were given." },
      ]);
    }
    start = sql`(${receivedEmails.createdAt}, ${receivedEmails.id}) < (${last.createdAt.getTime()}, ${last.id})`;
  }

  const [[membership], rows] = await db.batch([
    inboundActorMembershipQuery(actor),
    db
      .select(receivedSummarySelection)
      .from(receivedEmails)
      .where(and(inScope, start))
      .orderBy(desc(receivedEmails.createdAt), desc(receivedEmails.id))
      .limit(limit),
  ]);
  assertInboundActor(membership, "messages.read");
  return rows;
}

type ConsoleReader = { actorUserId: string; orgId: string };

export const RECEIVED_EMAIL_PAGE_SIZE = 50;

/** One console page of received mail from both environments, newest first. */
export async function listReceivedEmailPage(
  input: ConsoleReader & {
    /** From 1. A page past the end gives the last one. */
    page: number;
    search?: string | null;
  },
): Promise<{
  emails: Array<ReceivedEmailSummary & { environment: string }>;
  page: number;
  total: number;
  totalPages: number;
}> {
  const matching = and(
    eq(receivedEmails.orgId, input.orgId),
    input.search
      ? or(
          containsInsensitive(receivedEmails.from, input.search),
          containsInsensitive(receivedEmails.subject, input.search),
          containsInsensitive(receivedEmails.to, input.search),
        )
      : undefined,
  );
  const read = async (page: number) => {
    const [[membership], emails, [counted]] = await db.batch([
      inboundActorMembershipQuery(input),
      db
        .select({ ...receivedSummarySelection, environment: receivedEmails.environment })
        .from(receivedEmails)
        .where(matching)
        .orderBy(desc(receivedEmails.createdAt), desc(receivedEmails.id))
        .limit(RECEIVED_EMAIL_PAGE_SIZE)
        .offset((page - 1) * RECEIVED_EMAIL_PAGE_SIZE),
      db.select({ total: count() }).from(receivedEmails).where(matching),
    ]);
    assertInboundActor(membership, "messages.read");
    const total = Number(counted?.total ?? 0);
    return {
      emails,
      page,
      total,
      totalPages: Math.max(1, Math.ceil(total / RECEIVED_EMAIL_PAGE_SIZE)),
    };
  };

  const requested = Number.isSafeInteger(input.page) && input.page > 0 ? input.page : 1;
  const found = await read(Math.min(requested, 1_000_000));
  return found.page > found.totalPages ? read(found.totalPages) : found;
}

/** One received email with its attachments' details, for the console. */
export async function openReceivedEmail(
  input: ConsoleReader & { receivedEmailId: string },
): Promise<{ attachments: ReceivedEmailAttachmentRecord[]; email: ReceivedEmailRecord }> {
  const [[membership], [row], attachments] = await db.batch([
    inboundActorMembershipQuery(input),
    db
      .select()
      .from(receivedEmails)
      .where(
        and(eq(receivedEmails.id, input.receivedEmailId), eq(receivedEmails.orgId, input.orgId)),
      )
      .limit(1),
    db
      .select(RECEIVED_ATTACHMENT_SELECTION)
      .from(receivedEmailAttachments)
      .where(eq(receivedEmailAttachments.receivedEmailId, input.receivedEmailId))
      .orderBy(asc(receivedEmailAttachments.position), asc(receivedEmailAttachments.id)),
  ]);
  assertInboundActor(membership, "messages.read");
  if (!row) throw new MessageStatusError("MESSAGE_NOT_FOUND");
  return { attachments, email: recordFromRow(row) };
}

/** The bytes of one received attachment, for a signed-in member. */
export async function readReceivedEmailAttachment(
  input: ConsoleReader & {
    attachmentId: string;
    receivedEmailId: string;
    store?: AttachmentStore;
  },
): Promise<{ bytes: Buffer; contentType: string; filename: string }> {
  const [[membership], [row]] = await db.batch([
    inboundActorMembershipQuery(input),
    db
      .select({
        byteSize: receivedEmailAttachments.byteSize,
        contentSha256: receivedEmailAttachments.contentSha256,
        contentType: receivedEmailAttachments.contentType,
        filename: receivedEmailAttachments.filename,
        storageKey: receivedEmailAttachments.storageKey,
      })
      .from(receivedEmailAttachments)
      .innerJoin(receivedEmails, eq(receivedEmails.id, receivedEmailAttachments.receivedEmailId))
      .where(
        and(
          eq(receivedEmailAttachments.id, input.attachmentId),
          eq(receivedEmails.id, input.receivedEmailId),
          eq(receivedEmails.orgId, input.orgId),
        ),
      )
      .limit(1),
  ]);
  assertInboundActor(membership, "messages.read");
  if (!row) throw new MessageStatusError("MESSAGE_NOT_FOUND");
  const bytes = await (input.store ?? configuredAttachmentStore).read(row.storageKey);
  verifyStoredAttachment({
    content: bytes,
    contentSha256: row.contentSha256,
    size: row.byteSize,
  });
  return { bytes, contentType: row.contentType, filename: row.filename };
}

export async function getReceivedEmail(input: {
  actorUserId?: string | null;
  orgId: string;
  receivedEmailId: string;
  environment: "live" | "test";
}): Promise<ReceivedEmailRecord> {
  if (input.actorUserId !== undefined && !input.actorUserId) {
    throw new AuthorizationError("messages.read");
  }
  if (!UUID_PATTERN.test(input.receivedEmailId)) {
    if (input.actorUserId !== undefined) {
      await requireInboundActor(
        { actorUserId: input.actorUserId, orgId: input.orgId },
        "messages.read",
      );
    }
    throw new MessageStatusError("MESSAGE_NOT_FOUND");
  }

  const emailQuery = db
    .select()
    .from(receivedEmails)
    .where(
      and(
        eq(receivedEmails.id, input.receivedEmailId),
        eq(receivedEmails.orgId, input.orgId),
        eq(receivedEmails.environment, input.environment),
      ),
    )
    .limit(1);

  let row: typeof receivedEmails.$inferSelect | undefined;
  if (input.actorUserId !== undefined) {
    const [[membership], [found]] = await db.batch([
      inboundActorMembershipQuery({
        actorUserId: input.actorUserId,
        orgId: input.orgId,
      }),
      emailQuery,
    ]);
    assertInboundActor(membership, "messages.read");
    row = found;
  } else {
    [row] = await emailQuery;
  }

  if (!row) {
    throw new MessageStatusError("MESSAGE_NOT_FOUND");
  }

  return recordFromRow(row);
}

export { inboundEmailApiBody } from "@/lib/inbound-core";
export type { InboundEmailInput } from "@/lib/inbound-core";

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export type ReceivedEmailAttachmentRecord = {
  byteSize: number;
  contentId: string | null;
  contentType: string;
  createdAt: Date;
  filename: string;
  id: string;
  receivedEmailId: string;
};

const RECEIVED_ATTACHMENT_SELECTION = {
  byteSize: receivedEmailAttachments.byteSize,
  contentId: receivedEmailAttachments.contentId,
  contentType: receivedEmailAttachments.contentType,
  createdAt: receivedEmailAttachments.createdAt,
  filename: receivedEmailAttachments.filename,
  id: receivedEmailAttachments.id,
  receivedEmailId: receivedEmailAttachments.receivedEmailId,
};

export async function listReceivedEmailAttachments(input: {
  actorUserId?: string | null;
  environment: "live" | "test";
  orgId: string;
  receivedEmailId: string;
}): Promise<ReceivedEmailAttachmentRecord[]> {
  if (input.actorUserId !== undefined && !input.actorUserId) {
    throw new AuthorizationError("messages.read");
  }
  if (!UUID_PATTERN.test(input.receivedEmailId)) {
    if (input.actorUserId !== undefined) {
      await requireInboundActor(
        { actorUserId: input.actorUserId, orgId: input.orgId },
        "messages.read",
      );
    }
    throw new MessageStatusError("MESSAGE_NOT_FOUND");
  }

  const emailQuery = db
    .select({ id: receivedEmails.id })
    .from(receivedEmails)
    .where(
      and(
        eq(receivedEmails.id, input.receivedEmailId),
        eq(receivedEmails.orgId, input.orgId),
        eq(receivedEmails.environment, input.environment),
      ),
    )
    .limit(1);
  const attachmentsQuery = db
    .select(RECEIVED_ATTACHMENT_SELECTION)
    .from(receivedEmailAttachments)
    .where(eq(receivedEmailAttachments.receivedEmailId, input.receivedEmailId))
    .orderBy(
      asc(receivedEmailAttachments.position),
      asc(receivedEmailAttachments.id),
    );

  let email: { id: string } | undefined;
  let attachments: ReceivedEmailAttachmentRecord[];
  if (input.actorUserId !== undefined) {
    const [[membership], [foundEmail], foundAttachments] = await db.batch([
      inboundActorMembershipQuery({
        actorUserId: input.actorUserId,
        orgId: input.orgId,
      }),
      emailQuery,
      attachmentsQuery,
    ]);
    assertInboundActor(membership, "messages.read");
    email = foundEmail;
    attachments = foundAttachments;
  } else {
    [[email], attachments] = await db.batch([emailQuery, attachmentsQuery]);
  }

  if (!email) {
    throw new MessageStatusError("MESSAGE_NOT_FOUND");
  }

  return attachments;
}

export async function getReceivedEmailAttachment(input: {
  actorUserId?: string | null;
  attachmentId: string;
  environment: "live" | "test";
  orgId: string;
  receivedEmailId: string;
}): Promise<ReceivedEmailAttachmentRecord> {
  if (input.actorUserId !== undefined && !input.actorUserId) {
    throw new AuthorizationError("messages.read");
  }
  if (
    !UUID_PATTERN.test(input.receivedEmailId) ||
    !UUID_PATTERN.test(input.attachmentId)
  ) {
    if (input.actorUserId !== undefined) {
      await requireInboundActor(
        { actorUserId: input.actorUserId, orgId: input.orgId },
        "messages.read",
      );
    }
    throw new MessageStatusError("MESSAGE_NOT_FOUND");
  }

  const attachmentQuery = db
    .select(RECEIVED_ATTACHMENT_SELECTION)
    .from(receivedEmailAttachments)
    .innerJoin(
      receivedEmails,
      eq(receivedEmails.id, receivedEmailAttachments.receivedEmailId),
    )
    .where(
      and(
        eq(receivedEmailAttachments.id, input.attachmentId),
        eq(receivedEmailAttachments.receivedEmailId, input.receivedEmailId),
        eq(receivedEmails.orgId, input.orgId),
        eq(receivedEmails.environment, input.environment),
      ),
    )
    .limit(1);

  let row: ReceivedEmailAttachmentRecord | undefined;
  if (input.actorUserId !== undefined) {
    const [[membership], [found]] = await db.batch([
      inboundActorMembershipQuery({
        actorUserId: input.actorUserId,
        orgId: input.orgId,
      }),
      attachmentQuery,
    ]);
    assertInboundActor(membership, "messages.read");
    row = found;
  } else {
    [row] = await attachmentQuery;
  }

  if (!row) {
    throw new MessageStatusError("MESSAGE_NOT_FOUND");
  }

  return row;
}
