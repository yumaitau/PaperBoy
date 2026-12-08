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
  const recipientDomain = message.to.split("@").pop()?.toLowerCase() ?? "?";
  // Outcome log: recipient domain and result only, never addresses or content.
  const outcome = (result: string, detail?: string) =>
    console.log(
      JSON.stringify({ inbound: result, domain: recipientDomain, ...(detail ? { detail } : {}) }),
    );

  const sinkhole = inboundSinkholeReasonFromPayload({ email: raw });
  if (sinkhole) {
    outcome("discarded", sinkhole);
    return; // Bounces and auto-replies are accepted and dropped, as before.
  }

  const recipient = message.to.toLowerCase();
  const orgId = await findLiveOrgForInboundRecipients([recipient]);
  if (!orgId) {
    outcome("rejected", "no organisation owns this recipient domain");
    message.setReject("Unknown recipient.");
    return;
  }

  try {
    const result = await receiveInboundEmail({
      envelopeRecipients: [recipient],
      payload: { email: raw },
      principal: { environment: "live", orgId },
    });
    outcome("discarded" in result ? "discarded" : "stored");
  } catch (error) {
    outcome(
      "failed",
      error instanceof Error ? `${error.name}: ${error.message.split("\n")[0]?.slice(0, 200)}` : "unknown",
    );
    throw error;
  } finally {
    await flushJobDispatches();
  }
}
