import type { ApiKeyPrincipal } from "@/lib/api-key-auth";
import { requireKeyScope } from "@/lib/authorization";
import { getEmailMetrics } from "@/lib/email-metrics";
import type { MessageHttpServices } from "@/lib/message-http";
import {
  getMessageDetail,
  listMessageEvents,
} from "@/lib/message-events";
import { cancelEmail, rescheduleEmail, retryEmail } from "@/lib/message-lifecycle";
import {
  attachmentDownloadUrl,
  getMessageAttachment,
  listMessageAttachments,
  resolveShareOrigin,
  shareEmail,
  signMessageAttachmentDownloadUrl,
} from "@/lib/message-sharing";
import {
  getMessageDeliveryOverview,
  type MessageDeliveryOverviewRecord,
} from "@/lib/message-statuses";

function context(principal: ApiKeyPrincipal, messageId: string) {
  return {
    actorUserId: principal.actorUserId,
    environment: principal.environment,
    messageId,
    orgId: principal.orgId,
  };
}

const MAX_LIST_PAGE = 1_000_000;
const UNSIGNED_INT_PATTERN = /^\d+$/;

function boundedPage(value: unknown): number {
  if (typeof value !== "string") return 1;
  const trimmed = value.trim();
  if (!UNSIGNED_INT_PATTERN.test(trimmed)) return 1;
  const page = Number(trimmed);
  return Number.isSafeInteger(page) && page >= 1
    ? Math.min(page, MAX_LIST_PAGE)
    : 1;
}

function boundedLimit(value: unknown): number {
  if (typeof value !== "string") return 20;
  const trimmed = value.trim();
  if (!UNSIGNED_INT_PATTERN.test(trimmed)) return 20;
  const limit = Number(trimmed);
  if (!Number.isSafeInteger(limit)) return 20;
  return Math.max(1, Math.min(limit, 100));
}

export const messageApiServices: MessageHttpServices = {
  cancel: (principal, messageId) => {
    requireKeyScope(principal.scopes, "messages.send");
    return cancelEmail({ messageId, principal });
  },
  retry: (principal, messageId) => {
    requireKeyScope(principal.scopes, "messages.send");
    return retryEmail({ messageId, principal });
  },
  get: (principal, messageId) => {
    requireKeyScope(principal.scopes, "messages.read");
    return getMessageDetail(context(principal, messageId));
  },
  list: async (
    principal,
    query,
  ): Promise<{
    limit: number;
    messages: MessageDeliveryOverviewRecord[];
    page: number;
    total: number;
  }> => {
    requireKeyScope(principal.scopes, "messages.read");
    const page = boundedPage(query.page);
    const limit = boundedLimit(query.limit);
    const overview = await getMessageDeliveryOverview({
      actorUserId: principal.actorUserId,
      environment: principal.environment,
      includeCounts: false,
      limit,
      offset: (page - 1) * limit,
      orgId: principal.orgId,
      status: query.status,
    });
    return {
      limit,
      messages: overview.messages,
      page,
      total: overview.total,
    };
  },
  listEvents: (principal, messageId) => {
    requireKeyScope(principal.scopes, "messages.read");
    return listMessageEvents(context(principal, messageId));
  },
  listAttachments: (principal, messageId) => {
    requireKeyScope(principal.scopes, "messages.read");
    return listMessageAttachments(context(principal, messageId));
  },
  getAttachment: (principal, messageId, attachmentId) => {
    requireKeyScope(principal.scopes, "messages.read");
    return getMessageAttachment({
      ...context(principal, messageId),
      attachmentId,
    });
  },
  attachmentDownloadUrl: (principal, messageId, attachmentId, origin) => {
    requireKeyScope(principal.scopes, "messages.read");
    return attachmentDownloadUrl({
      ...context(principal, messageId),
      attachmentId,
      baseUrl: resolveShareOrigin(origin),
    });
  },
  signAttachmentDownloadUrl: (messageId, attachmentId, origin) =>
    signMessageAttachmentDownloadUrl({
      attachmentId,
      baseUrl: resolveShareOrigin(origin),
      messageId,
    }),
  share: (principal, messageId, input) => {
    requireKeyScope(principal.scopes, "emails.share");
    return shareEmail({
      ...context(principal, messageId),
      baseUrl: resolveShareOrigin(input.origin),
      expiresIn: input.expiresIn,
    });
  },
  metrics: (principal, query) => {
    requireKeyScope(principal.scopes, "emails.metrics");
    return getEmailMetrics({
      actorUserId: principal.actorUserId,
      environment: principal.environment,
      orgId: principal.orgId,
      rawQuery: {
        broadcast_id: query["broadcast_id"],
        dimensions: query["dimensions"],
        domain_id: query["domain_id"],
        email_id: query["email_id"],
        end_date: query["end_date"],
        granularity: query["granularity"],
        metrics: query["metrics"],
        start_date: query["start_date"],
        timezone: query["timezone"],
      },
    });
  },
  reschedule: (principal, messageId, payload) => {
    requireKeyScope(principal.scopes, "messages.send");
    return rescheduleEmail({ messageId, payload, principal });
  },
};
