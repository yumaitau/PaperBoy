import { and, eq } from "drizzle-orm";
import { db } from "@/db";
import { messages, orgMembers } from "@/db/schema";
import type { AttachmentStore } from "@/lib/attachment-storage";
import {
  isOrgRole,
  requirePermission,
} from "@/lib/authorization";
import { buildArchiveMimeMessage } from "@/lib/email-delivery";
import { deliveredText } from "@/lib/html-to-text";
import { normalizeEmailAddress } from "@/lib/email-core";
import { MessageStatusError } from "@/lib/message-status-core";
import { MESSAGE_ID_PATTERN } from "@/lib/message-statuses";
import { publicMessageContent } from "@/lib/organization-invite-content";
import {
  loadVerifiedMessageAttachmentBlobs,
  messageAttachmentRowsQuery,
} from "@/lib/stored-message-attachments";

function membershipQuery(input: { actorUserId: string; orgId: string }) {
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

function assertMimeDownload(membership: { role: string } | undefined): void {
  if (!membership || !isOrgRole(membership.role)) {
    throw new MessageStatusError("MEMBERSHIP_REQUIRED");
  }
  requirePermission(membership.role, "messages.downloadMime");
}

async function requireMimeDownload(input: {
  actorUserId: string;
  orgId: string;
}): Promise<void> {
  const [membership] = await membershipQuery(input);
  assertMimeDownload(membership);
}

/**
 * Require owner-only messages.downloadMime permission and tenant-scoped message
 * access before reconstructing an unsigned archive from stored content and
 * integrity-checked attachment bytes. Retain BCC and Reply-To for the owner's
 * archive; never use this result for delivery. Provider DKIM/ARC signatures
 * are not reproduced. Authorization, missing-message, and attachment-storage
 * errors propagate.
 */
export async function buildOwnerMessageMime(input: {
  actorUserId: string;
  attachmentStore?: AttachmentStore;
  messageId: string;
  orgId: string;
}): Promise<Buffer> {
  if (!MESSAGE_ID_PATTERN.test(input.messageId)) {
    await requireMimeDownload(input);
    throw new MessageStatusError("MESSAGE_NOT_FOUND");
  }

  const [[membership], [row], attachmentRows] = await db.batch([
    membershipQuery(input),
    db
      .select({
        bcc: messages.bcc,
        cc: messages.cc,
        createdAt: messages.createdAt,
        from: messages.from,
        headers: messages.headers,
        html: messages.html,
        id: messages.id,
        lastAttemptAt: messages.lastAttemptAt,
        replyTo: messages.replyTo,
        subject: messages.subject,
        tags: messages.tags,
        text: messages.textBody,
        to: messages.to,
      })
      .from(messages)
      .where(
        and(
          eq(messages.id, input.messageId),
          eq(messages.orgId, input.orgId),
        ),
      )
      .limit(1),
    messageAttachmentRowsQuery(input.messageId),
  ]);
  assertMimeDownload(membership);

  if (!row) {
    throw new MessageStatusError("MESSAGE_NOT_FOUND");
  }

  const attachments = await loadVerifiedMessageAttachmentBlobs({
    attachmentStore: input.attachmentStore,
    rows: attachmentRows,
  });
  const sender = normalizeEmailAddress(row.from);
  const senderDomain = sender?.split("@").at(-1);
  if (!senderDomain) throw new Error("Stored message sender is invalid.");
  const content = publicMessageContent(row);

  return buildArchiveMimeMessage({
    attachments: attachments.map((attachment) => ({
      content: attachment.content,
      contentId: attachment.contentId,
      contentType: attachment.contentType,
      filename: attachment.filename,
    })),
    bcc: row.bcc,
    cc: row.cc,
    date: row.lastAttemptAt ?? row.createdAt,
    extraHeaders: { "X-PaperBoy-Message-ID": row.id },
    from: row.from,
    headers: row.headers,
    html: content.html,
    messageId: `<${row.id}@${senderDomain}>`,
    replyTo: row.replyTo,
    subject: row.subject,
    text: deliveredText(content),
    to: row.to,
  });
}
