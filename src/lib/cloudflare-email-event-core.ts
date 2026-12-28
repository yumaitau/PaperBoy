import { normalizeEmailAddress } from "@/lib/email-core";
import type { OutboundProviderEvent } from "@/lib/outbound-provider-core";

const EVENT_PREFIX = "cf.email.sending.message.";

function isRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function identifier(value: unknown): string | undefined {
  return typeof value === "string" && /^[^\s\u0000-\u001f\u007f]{1,512}$/.test(value)
    ? value
    : undefined;
}

/** A short code such as "5.1.1" or "permanent_failure", never free text. */
function code(value: unknown): string | undefined {
  return typeof value === "string" && /^[A-Za-z0-9_.:-]{1,64}$/.test(value) ? value : undefined;
}

/** Whether a queue message is an Email Service event rather than one of our jobs. */
export function isCloudflareEmailEvent(body: unknown): boolean {
  return isRecord(body) && isRecord(body.source) && body.source.type === "email.sending";
}

/**
 * Map one Email Service event from a Queues event subscription. Returns nothing
 * for "delivered", which PaperBoy records when Cloudflare accepts the message,
 * and for types it does not know. Subjects, addresses, and SMTP replies are left
 * out of the event's data.
 *
 * https://developers.cloudflare.com/queues/event-subscriptions/events-schemas/
 */
export function mapCloudflareEmailEvent(input: {
  payload: unknown;
  receivedAt: Date;
}): OutboundProviderEvent[] {
  if (!isCloudflareEmailEvent(input.payload)) {
    throw new TypeError("Cloudflare Email provider event shape is invalid.");
  }
  const { metadata, payload: body, type } = input.payload as Record<string, unknown>;
  if (!isRecord(body)) {
    throw new TypeError("Cloudflare Email provider event shape is invalid.");
  }
  const name = typeof type === "string" && type.startsWith(EVENT_PREFIX)
    ? type.slice(EVENT_PREFIX.length)
    : "";
  if (!["bounced", "complained", "deferred", "failed", "rejected"].includes(name)) return [];

  const providerMessageId = identifier(body.messageId);
  if (!providerMessageId) {
    throw new TypeError("Cloudflare Email provider event message ID is invalid.");
  }
  const part = (key: string) => (isRecord(body[key]) ? body[key] : {});
  const bounce = part("bounce");
  const hardBounce = name === "bounced" && bounce.type === "hard";
  const recipient = normalizeEmailAddress(body.recipient);
  const reason = name === "complained" ? "complained" : hardBounce ? "bounced" : null;
  const occurredAt = new Date(
    isRecord(metadata) && typeof metadata.eventTimestamp === "string"
      ? metadata.eventTimestamp
      : Number.NaN,
  );
  const data: Record<string, unknown> = {
    provider: "cloudflare-email",
    provider_event: `${EVENT_PREFIX}${name}`,
  };
  if (["bounced", "failed", "rejected"].includes(name)) {
    data.bounce_type = hardBounce
      ? "Permanent"
      : bounce.type === "soft"
        ? "Transient"
        : "Undetermined";
    const detail = code(
      bounce.classification ?? part("failure").reason ?? part("rejection").reason,
    );
    if (detail) data.bounce_subtype = detail;
  }
  const status = code(part("delivery").smtpEnhancedStatusCode);
  if (status) data.status = status;

  return [
    {
      data,
      messageId: null,
      occurredAt: Number.isFinite(occurredAt.getTime()) ? occurredAt : input.receivedAt,
      providerEventId: identifier(body.eventId),
      providerMessageId,
      ...(reason && recipient ? { suppressions: [{ email: recipient, reason }] } : {}),
      type: name === "complained" || name === "deferred" ? name : "bounced",
    },
  ];
}
