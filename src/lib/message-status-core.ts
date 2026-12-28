import type {
  MessageDeliveryMode,
  MessageStatus,
} from "@/lib/email-core";
import type { OutboundProvider } from "@/lib/outbound-provider-core";

/** Marks an email that was with the provider when its broadcast was deleted. */
export const BROADCAST_DELETED = "broadcast_deleted";

export type MessageDeliveryStatusRecord = {
  attemptCount: number;
  cancelledAt: Date | null;
  createdAt: Date;
  deliveryMode: MessageDeliveryMode;
  domainId: string | null;
  environment: "live" | "test";
  failedAt: Date | null;
  failureReason: string | null;
  id: string;
  lastAttemptAt: Date | null;
  lastErrorCode: string | null;
  leaseExpiresAt: Date | null;
  nextAttemptAt: Date | null;
  provider: OutboundProvider;
  providerMessageId: string | null;
  scheduledAt: Date | null;
  sentAt: Date | null;
  status: MessageStatus;
  updatedAt: Date;
};

export type MessageDeliveryOverviewRecord = MessageDeliveryStatusRecord & {
  /** What the recipient's side reported after the message was sent, if bad. */
  feedback: "bounced" | "complained" | null;
  from: string;
  subject: string;
  to: string[];
};

export const MESSAGE_LOG_SORTS = [
  "created",
  "status",
  "subject",
  "attempts",
] as const;
export type MessageLogSort = (typeof MESSAGE_LOG_SORTS)[number];
export type MessageLogOrder = "asc" | "desc";
export const MESSAGE_LOG_PAGE_SIZE = 100;
export const MESSAGE_LOG_QUERY_MAX = 200;

export type MessageDeliveryStatusFilters = {
  createdAtBefore?: Date;
  createdAtFrom?: Date;
  domainId?: string;
  query?: string;
  status?: MessageStatus;
};

export type MessageDeliveryCounts = Record<MessageStatus, number>;

export function parseMessageLogQuery(
  value: unknown,
): string | undefined {
  if (typeof value !== "string") return undefined;
  const query = value
    .toWellFormed()
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .trim();
  if (!query) return undefined;
  if (query.length <= MESSAGE_LOG_QUERY_MAX) return query;
  let bounded = query.slice(0, MESSAGE_LOG_QUERY_MAX);
  if (/[\ud800-\udbff]$/.test(bounded)) {
    bounded = bounded.slice(0, -1);
  }
  return bounded.trimEnd() || undefined;
}

export function parseMessageLogSort(
  value: unknown,
): MessageLogSort {
  return typeof value === "string" && MESSAGE_LOG_SORTS.includes(value as MessageLogSort)
    ? (value as MessageLogSort)
    : "created";
}

export function parseMessageLogOrder(
  value: unknown,
): MessageLogOrder {
  return value === "asc" ? "asc" : "desc";
}

const MAX_MESSAGE_LOG_PAGE = 1_000_000;

export function parseMessageLogPage(value: unknown): number {
  if (typeof value !== "string" || !/^\d+$/.test(value)) return 1;
  const page = Number(value);
  return Number.isSafeInteger(page) && page >= 1 && page <= MAX_MESSAGE_LOG_PAGE
    ? page
    : 1;
}

export class MessageStatusError extends Error {
  constructor(readonly code: "MEMBERSHIP_REQUIRED" | "MESSAGE_NOT_FOUND") {
    super(code);
    this.name = "MessageStatusError";
  }
}
