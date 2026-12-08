import {
  inboundSinkholeReasonFromPayload,
  MAX_INBOUND_RAW_BYTES,
} from "@/lib/inbound-core";
import {
  findLiveOrgForInboundRecipients,
  receiveInboundEmail,
} from "@/lib/inbound";
import { flushJobDispatches } from "@/lib/job-queue";

/**
 * The parts of the Workers `ForwardableEmailMessage` this handler uses,
 * declared structurally so it type-checks (and is testable) without the
 * Workers ambient types. A real ForwardableEmailMessage satisfies it.
 */
export type InboundEmailMessage = {
  readonly raw: ReadableStream<Uint8Array>;
  readonly rawSize: number;
  readonly to: string;
  setReject(reason: string): void;
};

/**
 * Email Routing entry point (replaces SES receiving -> S3 -> Lambda -> REST).
 *
 * The envelope recipient (`message.to`) routes the mail to the single live
 * organisation that owns the recipient domain, as the SES/S3 poller did.
 * Unknown recipients are rejected permanently; transient failures throw so the
 * sending MTA retries (Cloudflare answers 4xx).
 */
export async function handleInboundEmail(
  message: InboundEmailMessage,
): Promise<void> {
  if (message.rawSize > MAX_INBOUND_RAW_BYTES) {
    message.setReject("Message exceeds the PaperBoy inbound size limit.");
    return;
  }

  const raw = await new Response(message.raw).text();
  if (inboundSinkholeReasonFromPayload({ email: raw })) {
    return; // Bounces and auto-replies are accepted and dropped, as before.
  }

  const recipient = message.to.toLowerCase();
  const orgId = await findLiveOrgForInboundRecipients([recipient]);
  if (!orgId) {
    message.setReject("Unknown recipient.");
    return;
  }

  try {
    await receiveInboundEmail({
      envelopeRecipients: [recipient],
      payload: { email: raw },
      principal: { environment: "live", orgId },
    });
  } finally {
    await flushJobDispatches();
  }
}
