import type { ApiKeyEnvironment } from "@/lib/api-key-crypto";
import { and, asc, eq } from "drizzle-orm";
import { db } from "@/db";
import {
  attachmentStore as configuredAttachmentStore,
  verifyStoredAttachment,
  type AttachmentStore,
} from "@/lib/attachment-storage";
import {
  isOrgRole,
  requirePermission,
} from "@/lib/authorization";
import { EmailError } from "@/lib/email-core";
import {
  messageAttachments,
  messages,
  orgMembers,
  receivedEmailAttachments,
  receivedEmails,
} from "@/db/schema";
import { MessageStatusError } from "@/lib/message-status-core";
import { publicMessageContent } from "@/lib/organization-invite-content";
import {
  createShareToken,
  parseShareExpiry,
  ShareConfigurationError,
  verifyShareToken,
} from "@/lib/share-links";

export { ShareConfigurationError };

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export type SharedEmailRecord = {
  expiresAt: Date;
  from: string;
  html: string | null;
  id: string;
  subject: string;
  text: string | null;
  to: string[];
};

export type MessageAttachmentRecord = {
  byteSize: number;
  contentId: string | null;
  contentType: string;
  createdAt: Date;
  filename: string;
  id: string;
  messageId: string;
};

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

function assertMessagePermission(
  membership: { role: string } | undefined,
  permission: "emails.share" | "messages.read",
): void {
  if (!membership || !isOrgRole(membership.role)) {
    throw new MessageStatusError("MEMBERSHIP_REQUIRED");
  }

  requirePermission(membership.role, permission);
}

async function requireMessagePermission(input: {
  actorUserId: string | null;
  orgId: string;
  permission: "emails.share" | "messages.read";
}): Promise<void> {
  if (!input.actorUserId) {
    throw new MessageStatusError("MEMBERSHIP_REQUIRED");
  }

  const [membership] = await membershipQuery({
    actorUserId: input.actorUserId,
    orgId: input.orgId,
  });
  assertMessagePermission(membership, input.permission);
}

async function requireMessageInOrg(input: {
  actorUserId: string | null;
  environment: ApiKeyEnvironment;
  messageId: string;
  orgId: string;
  permission: "emails.share" | "messages.read";
}): Promise<{ environment: "live" | "test"; id: string }> {
  if (!input.actorUserId) {
    throw new MessageStatusError("MEMBERSHIP_REQUIRED");
  }
  if (!UUID_PATTERN.test(input.messageId)) {
    await requireMessagePermission(input);
    throw new MessageStatusError("MESSAGE_NOT_FOUND");
  }

  const [[membership], [row]] = await db.batch([
    membershipQuery({ actorUserId: input.actorUserId, orgId: input.orgId }),
    db
      .select({ environment: messages.environment, id: messages.id })
      .from(messages)
      .where(
        and(
          eq(messages.id, input.messageId),
          eq(messages.orgId, input.orgId),
          eq(messages.environment, input.environment),
        ),
      )
      .limit(1),
  ]);
  assertMessagePermission(membership, input.permission);

  if (!row) {
    throw new MessageStatusError("MESSAGE_NOT_FOUND");
  }

  return { environment: row.environment === "live" ? "live" : "test", id: row.id };
}

function publicBaseUrl(baseUrl?: string): string {
  const raw =
    baseUrl !== undefined
      ? baseUrl
      : process.env.PAPERBOY_PUBLIC_URL !== undefined
        ? process.env.PAPERBOY_PUBLIC_URL
        : process.env.BETTER_AUTH_URL;
  if (!raw || raw !== raw.trim() || /[\u0000-\u001f\u007f]/.test(raw)) {
    throw new ShareConfigurationError();
  }

  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ShareConfigurationError();
  }
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(
    url.hostname.toLowerCase(),
  );
  const insecureLoopback =
    url.protocol === "http:" &&
    loopback &&
    process.env.NODE_ENV !== "production";
  if (
    (url.protocol !== "https:" && !insecureLoopback) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new ShareConfigurationError();
  }
  return url.toString().replace(/\/+$/, "");
}

/**
 * Resolve the trusted public origin for signed share and attachment download
 * URLs. Always prefers operator-configured `PAPERBOY_PUBLIC_URL` (then
 * `BETTER_AUTH_URL`) over an untrusted HTTP request Host/origin so Host-header
 * spoofing cannot redirect signed bearer tokens to an attacker origin. In
 * production, fails closed if neither environment variable is configured.
 */
export function resolveShareOrigin(fallbackOrigin?: string): string {
  if (process.env.PAPERBOY_PUBLIC_URL !== undefined) {
    return publicBaseUrl(process.env.PAPERBOY_PUBLIC_URL);
  }
  if (process.env.BETTER_AUTH_URL !== undefined) {
    return publicBaseUrl(process.env.BETTER_AUTH_URL);
  }
  if (process.env.NODE_ENV === "production") {
    throw new ShareConfigurationError();
  }
  return publicBaseUrl(fallbackOrigin);
}

export async function shareEmail(input: {
  actorUserId: string | null;
  environment: ApiKeyEnvironment;
  baseUrl?: string;
  expiresIn?: unknown;
  messageId: string;
  now?: Date;
  orgId: string;
}): Promise<{ expiresAt: Date; id: string; url: string }> {
  const message = await requireMessageInOrg({
    actorUserId: input.actorUserId,
    environment: input.environment,
    messageId: input.messageId,
    orgId: input.orgId,
    permission: "emails.share",
  });

  const expiresInSeconds = parseShareExpiry(input.expiresIn);

  if (expiresInSeconds === null) {
    throw new EmailError("VALIDATION_ERROR", [
      {
        field: "expires_in",
        message: "Use a duration like 10m, 2 hours, or 1 day, up to 48 hours.",
      },
    ]);
  }

  const now = input.now ?? new Date();
  const token = createShareToken({
    expiresInSeconds,
    now,
    subject: { messageId: message.id },
  });

  return {
    expiresAt: new Date(now.getTime() + expiresInSeconds * 1000),
    id: message.id,
    url: `${publicBaseUrl(input.baseUrl)}/share/${token}`,
  };
}

/**
 * The unsubscribe link of a broadcast is its recipient's own. Whoever is shown the
 * email could opt them out with it, also long after the share link has expired.
 */
function withoutUnsubscribeTokens<Text extends string | null>(text: Text): Text {
  return (text?.replace(/pbunsub_[\w.-]+/g, "hidden-by-paperboy") ?? text) as Text;
}

export async function getSharedEmail(input: {
  now?: Date;
  token: string;
}): Promise<SharedEmailRecord> {
  const verified = verifyShareToken({ now: input.now, token: input.token });

  if (!verified || "attachmentId" in verified) {
    throw new MessageStatusError("MESSAGE_NOT_FOUND");
  }

  const [row] = await db
    .select({
      from: messages.from,
      html: messages.html,
      id: messages.id,
      subject: messages.subject,
      textBody: messages.textBody,
      tags: messages.tags,
      to: messages.to,
    })
    .from(messages)
    .where(eq(messages.id, verified.messageId))
    .limit(1);

  if (!row) {
    throw new MessageStatusError("MESSAGE_NOT_FOUND");
  }

  const content = publicMessageContent({ html: row.html, text: row.textBody, tags: row.tags });
  return {
    expiresAt: verified.expiresAt,
    from: row.from,
    html: withoutUnsubscribeTokens(content.html),
    text: withoutUnsubscribeTokens(content.text),
    id: row.id,
    subject: row.subject,
    to: Array.isArray(row.to) ? row.to.map(String) : [],
  };
}

const attachmentSelection = {
  byteSize: messageAttachments.byteSize,
  contentId: messageAttachments.contentId,
  contentType: messageAttachments.contentType,
  createdAt: messageAttachments.createdAt,
  filename: messageAttachments.filename,
  id: messageAttachments.id,
  messageId: messageAttachments.messageId,
};

export async function listMessageAttachments(input: {
  actorUserId: string | null;
  environment: ApiKeyEnvironment;
  messageId: string;
  orgId: string;
}): Promise<MessageAttachmentRecord[]> {
  if (!input.actorUserId) {
    throw new MessageStatusError("MEMBERSHIP_REQUIRED");
  }
  if (!UUID_PATTERN.test(input.messageId)) {
    await requireMessagePermission({
      actorUserId: input.actorUserId,
      orgId: input.orgId,
      permission: "messages.read",
    });
    throw new MessageStatusError("MESSAGE_NOT_FOUND");
  }

  const [[membership], [message], attachments] = await db.batch([
    membershipQuery({ actorUserId: input.actorUserId, orgId: input.orgId }),
    db
      .select({ id: messages.id })
      .from(messages)
      .where(
        and(
          eq(messages.id, input.messageId),
          eq(messages.orgId, input.orgId),
          eq(messages.environment, input.environment),
        ),
      )
      .limit(1),
    db
      .select(attachmentSelection)
      .from(messageAttachments)
      .where(eq(messageAttachments.messageId, input.messageId))
      .orderBy(asc(messageAttachments.position), asc(messageAttachments.id)),
  ]);
  assertMessagePermission(membership, "messages.read");
  if (!message) {
    throw new MessageStatusError("MESSAGE_NOT_FOUND");
  }

  return attachments;
}

export async function getMessageAttachment(input: {
  actorUserId: string | null;
  environment: ApiKeyEnvironment;
  attachmentId: string;
  messageId: string;
  orgId: string;
}): Promise<MessageAttachmentRecord> {
  if (!input.actorUserId) {
    throw new MessageStatusError("MEMBERSHIP_REQUIRED");
  }
  if (
    !UUID_PATTERN.test(input.messageId) ||
    !UUID_PATTERN.test(input.attachmentId)
  ) {
    await requireMessagePermission({
      actorUserId: input.actorUserId,
      orgId: input.orgId,
      permission: "messages.read",
    });
    throw new MessageStatusError("MESSAGE_NOT_FOUND");
  }

  const [[membership], [row]] = await db.batch([
    membershipQuery({ actorUserId: input.actorUserId, orgId: input.orgId }),
    db
      .select(attachmentSelection)
      .from(messageAttachments)
      .innerJoin(messages, eq(messages.id, messageAttachments.messageId))
      .where(
        and(
          eq(messageAttachments.id, input.attachmentId),
          eq(messageAttachments.messageId, input.messageId),
          eq(messages.orgId, input.orgId),
          eq(messages.environment, input.environment),
        ),
      )
      .limit(1),
  ]);
  assertMessagePermission(membership, "messages.read");

  if (!row) {
    throw new MessageStatusError("MESSAGE_NOT_FOUND");
  }

  return row;
}

const ATTACHMENT_DOWNLOAD_TTL_SECONDS = 60 * 60;

/**
 * Sign a short-lived download URL for an outbound attachment that the caller
 * has already authorized and loaded for the current tenant/environment.
 */
export function signMessageAttachmentDownloadUrl(input: {
  attachmentId: string;
  baseUrl?: string;
  messageId: string;
  now?: Date;
}): { expiresAt: Date; url: string } {
  const now = input.now ?? new Date();
  const token = createShareToken({
    expiresInSeconds: ATTACHMENT_DOWNLOAD_TTL_SECONDS,
    now,
    subject: { attachmentId: input.attachmentId, messageId: input.messageId },
  });

  return {
    expiresAt: new Date(now.getTime() + ATTACHMENT_DOWNLOAD_TTL_SECONDS * 1000),
    url: `${publicBaseUrl(input.baseUrl)}/api/v1/attachments/download?token=${token}`,
  };
}

/**
 * Sign a short-lived download URL for a received attachment that the caller
 * has already authorized and loaded for the current tenant/environment.
 */
export function signReceivedAttachmentDownloadUrl(input: {
  attachmentId: string;
  baseUrl?: string;
  now?: Date;
  receivedEmailId: string;
}): { expiresAt: Date; url: string } {
  const now = input.now ?? new Date();
  const token = createShareToken({
    expiresInSeconds: ATTACHMENT_DOWNLOAD_TTL_SECONDS,
    now,
    subject: {
      attachmentId: input.attachmentId,
      receivedEmailId: input.receivedEmailId,
    },
  });

  return {
    expiresAt: new Date(now.getTime() + ATTACHMENT_DOWNLOAD_TTL_SECONDS * 1000),
    url: `${publicBaseUrl(input.baseUrl)}/api/v1/attachments/download?token=${token}`,
  };
}

export async function attachmentDownloadUrl(input: {
  actorUserId: string | null;
  environment: ApiKeyEnvironment;
  attachmentId: string;
  baseUrl?: string;
  messageId: string;
  now?: Date;
  orgId: string;
}): Promise<{ expiresAt: Date; url: string }> {
  if (!input.actorUserId) {
    throw new MessageStatusError("MEMBERSHIP_REQUIRED");
  }
  if (
    !UUID_PATTERN.test(input.messageId) ||
    !UUID_PATTERN.test(input.attachmentId)
  ) {
    await requireMessagePermission({
      actorUserId: input.actorUserId,
      orgId: input.orgId,
      permission: "messages.read",
    });
    throw new MessageStatusError("MESSAGE_NOT_FOUND");
  }

  const [[membership], [row]] = await db.batch([
    membershipQuery({ actorUserId: input.actorUserId, orgId: input.orgId }),
    db
      .select({ id: messageAttachments.id, messageId: messageAttachments.messageId })
      .from(messageAttachments)
      .innerJoin(messages, eq(messages.id, messageAttachments.messageId))
      .where(
        and(
          eq(messageAttachments.id, input.attachmentId),
          eq(messageAttachments.messageId, input.messageId),
          eq(messages.orgId, input.orgId),
          eq(messages.environment, input.environment),
        ),
      )
      .limit(1),
  ]);
  assertMessagePermission(membership, "messages.read");

  if (!row) {
    throw new MessageStatusError("MESSAGE_NOT_FOUND");
  }

  return signMessageAttachmentDownloadUrl({
    attachmentId: row.id,
    baseUrl: input.baseUrl,
    messageId: row.messageId,
    now: input.now,
  });
}

export async function downloadSharedAttachment(input: {
  now?: Date;
  store?: AttachmentStore;
  token: string;
}): Promise<{ bytes: Buffer; contentType: string; filename: string }> {
  const verified = verifyShareToken({ now: input.now, token: input.token });

  if (!verified || !("attachmentId" in verified)) {
    throw new MessageStatusError("MESSAGE_NOT_FOUND");
  }

  const store = input.store ?? configuredAttachmentStore;

  if ("receivedEmailId" in verified) {
    const [row] = await db
      .select({
        byteSize: receivedEmailAttachments.byteSize,
        contentSha256: receivedEmailAttachments.contentSha256,
        contentType: receivedEmailAttachments.contentType,
        filename: receivedEmailAttachments.filename,
        storageKey: receivedEmailAttachments.storageKey,
      })
      .from(receivedEmailAttachments)
      .where(
        and(
          eq(receivedEmailAttachments.id, verified.attachmentId),
          eq(receivedEmailAttachments.receivedEmailId, verified.receivedEmailId),
        ),
      )
      .limit(1);

    if (!row) {
      throw new MessageStatusError("MESSAGE_NOT_FOUND");
    }

    const bytes = await store.read(row.storageKey);
    verifyStoredAttachment({
      content: bytes,
      contentSha256: row.contentSha256,
      size: row.byteSize,
    });
    return { bytes, contentType: row.contentType, filename: row.filename };
  }

  const [row] = await db
    .select({
      byteSize: messageAttachments.byteSize,
      contentSha256: messageAttachments.contentSha256,
      contentType: messageAttachments.contentType,
      filename: messageAttachments.filename,
      storageKey: messageAttachments.storageKey,
    })
    .from(messageAttachments)
    .where(
      and(
        eq(messageAttachments.id, verified.attachmentId),
        eq(messageAttachments.messageId, verified.messageId),
      ),
    )
    .limit(1);

  if (!row) {
    throw new MessageStatusError("MESSAGE_NOT_FOUND");
  }

  const bytes = await store.read(row.storageKey);
  verifyStoredAttachment({
    content: bytes,
    contentSha256: row.contentSha256,
    size: row.byteSize,
  });

  return { bytes, contentType: row.contentType, filename: row.filename };
}

export async function receivedAttachmentDownloadUrl(input: {
  actorUserId?: string | null;
  attachmentId: string;
  baseUrl?: string;
  environment: "live" | "test";
  now?: Date;
  orgId: string;
  receivedEmailId: string;
}): Promise<{ expiresAt: Date; url: string }> {
  if (input.actorUserId !== undefined && !input.actorUserId) {
    throw new MessageStatusError("MEMBERSHIP_REQUIRED");
  }
  if (
    !UUID_PATTERN.test(input.receivedEmailId) ||
    !UUID_PATTERN.test(input.attachmentId)
  ) {
    if (input.actorUserId !== undefined) {
      await requireMessagePermission({
        actorUserId: input.actorUserId,
        orgId: input.orgId,
        permission: "messages.read",
      });
    }
    throw new MessageStatusError("MESSAGE_NOT_FOUND");
  }

  const attachmentQuery = db
    .select({ id: receivedEmailAttachments.id })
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

  let row: { id: string } | undefined;
  if (input.actorUserId !== undefined) {
    const [[membership], [found]] = await db.batch([
      membershipQuery({ actorUserId: input.actorUserId, orgId: input.orgId }),
      attachmentQuery,
    ]);
    assertMessagePermission(membership, "messages.read");
    row = found;
  } else {
    [row] = await attachmentQuery;
  }

  if (!row) {
    throw new MessageStatusError("MESSAGE_NOT_FOUND");
  }

  return signReceivedAttachmentDownloadUrl({
    attachmentId: row.id,
    baseUrl: input.baseUrl,
    now: input.now,
    receivedEmailId: input.receivedEmailId,
  });
}
