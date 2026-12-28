import { and, eq, inArray } from "drizzle-orm";
import { db } from "@/db";
import { messages } from "@/db/schema";
import { mapCloudflareEmailEvent } from "@/lib/cloudflare-email-event-core";
import type { OutboundProviderEvent } from "@/lib/outbound-provider-core";
import { OutboundProviderEventError } from "@/lib/outbound-provider-event-core";
import { ingestMappedProviderEvents } from "@/lib/outbound-provider-events";

/** How long to wait for a message that was sent moments ago to be recorded. */
const UNRECORDED_GRACE_MS = 60_000;

/**
 * Record one Email Service event from the queue: the message's event, its
 * webhooks, and a suppression after a hard bounce or complaint. Events for mail
 * that PaperBoy did not send are ignored. Throws while the message may still be
 * on its way into the database, so that the queue retries.
 */
export async function ingestCloudflareEmailEvent(payload: unknown, now = new Date()): Promise<void> {
  let mapped: OutboundProviderEvent | undefined;
  try {
    [mapped] = mapCloudflareEmailEvent({ payload, receivedAt: now });
  } catch {
    console.error("PaperBoy ignored a malformed Cloudflare Email event.");
    return;
  }
  const id = mapped?.providerMessageId?.replace(/^<|>$/g, "");
  if (!mapped || !id) return;

  // Cloudflare does not document whether the ID keeps the Message-ID's brackets.
  const found = await db
    .select({ orgId: messages.orgId, providerMessageId: messages.providerMessageId })
    .from(messages)
    .where(
      and(
        inArray(messages.providerMessageId, [id, `<${id}>`]),
        eq(messages.outboundProvider, "cloudflare-email"),
      ),
    )
    .limit(2);
  const [message] = found;
  if (found.length !== 1 || !message.providerMessageId) {
    if (now.getTime() - mapped.occurredAt.getTime() < UNRECORDED_GRACE_MS) {
      throw new OutboundProviderEventError("MESSAGE_DELIVERY_PENDING");
    }
    return;
  }
  await ingestMappedProviderEvents({
    mapped: [{ ...mapped, providerMessageId: message.providerMessageId }],
    now,
    orgId: message.orgId,
    // The envelope names the subscription; two of them must not look like two events.
    payload: (payload as { payload: unknown }).payload,
    provider: "cloudflare-email",
  });
}
