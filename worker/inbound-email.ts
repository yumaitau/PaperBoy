import { DomainError } from "@/lib/domain-core";
import { EmailError, parseEmailAddressField } from "@/lib/email-core";
import {
  inboundSinkholeReasonFromPayload,
  MAX_INBOUND_RAW_BYTES,
} from "@/lib/inbound-core";
import {
  findLiveOrgForInboundRecipients,
  receiveInboundEmail,
} from "@/lib/inbound";
import { databaseBytes, databaseNearlyFull } from "@/lib/database-size";
import { flushJobDispatches } from "@/lib/job-queue";
import { forgetMailPutOff, rememberMailPutOff } from "@/lib/mail-put-off";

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
 * Read a raw email stream up to `maxBytes` without buffering an unbounded body.
 * Returns `null` (and cancels the stream) if the stream exceeds `maxBytes`.
 * The bytes are not decoded: a message may use any charset, or several.
 */
async function readBoundedBytes(
  stream: ReadableStream<Uint8Array>,
  maxBytes: number,
): Promise<Uint8Array | null> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel("Message exceeds the PaperBoy inbound size limit.").catch(() => undefined);
        return null;
      }
      chunks.push(value);
    }
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    throw error;
  } finally {
    reader.releaseLock();
  }

  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return combined;
}

/** How full the database may be for mail from outside to be stored. */
const INBOUND_STOPS_AT_PERCENT = 95;

/**
 * Email Routing entry point (replaces SES receiving -> S3 -> Lambda -> REST).
 *
 * The envelope recipient (`message.to`) routes the mail to the single live
 * organisation that owns the recipient domain, as the SES/S3 poller did.
 * Unknown recipients and permanently invalid messages are rejected permanently
 * (5xx); transient failures throw so the sending MTA retries (4xx).
 */
export async function handleInboundEmail(
  message: InboundEmailMessage,
): Promise<void> {
  let stored: boolean;
  try {
    stored = await receive(message);
  } catch (error) {
    // Its sender waits and tries again, but hears nothing for days, and nor would we.
    await rememberMailPutOff().catch(() => undefined);
    throw error;
  }
  if (stored) await forgetMailPutOff().catch(() => undefined);
}

/** True once the mail is stored, false if it was turned away or dropped for good. */
async function receive(message: InboundEmailMessage): Promise<boolean> {
  const parsedTo = parseEmailAddressField(message.to);
  const recipientDomain = parsedTo?.domain ?? "?";
  // Outcome log: recipient domain and result only, never addresses or content.
  const outcome = (result: string, detail?: string) =>
    console.log(
      JSON.stringify({ inbound: result, domain: recipientDomain, ...(detail ? { detail } : {}) }),
    );

  if (
    !Number.isFinite(message.rawSize) ||
    message.rawSize < 0 ||
    message.rawSize > MAX_INBOUND_RAW_BYTES
  ) {
    outcome("rejected", "message exceeds inbound size limit");
    message.setReject("Message exceeds the PaperBoy inbound size limit.");
    return false;
  }

  if (!parsedTo) {
    outcome("rejected", "invalid envelope recipient");
    message.setReject("Unknown recipient.");
    return false;
  }

  const recipient = parsedTo.address;
  let orgId: string | null;
  try {
    orgId = await findLiveOrgForInboundRecipients([recipient]);
  } catch (error) {
    outcome("failed", "recipient lookup could not be completed");
    throw error;
  }
  if (!orgId) {
    outcome("rejected", "no organisation owns this recipient domain");
    message.setReject("Unknown recipient.");
    return false;
  }

  // Strangers must not take the last room there is, or sending stops as well. The
  // sender's server tries again for days.
  const percent = databaseNearlyFull(await databaseBytes());
  if (percent !== null && percent >= INBOUND_STOPS_AT_PERCENT) {
    outcome("failed", `the database is ${percent}% full`);
    throw new Error("The database is nearly full.");
  }

  const raw = await readBoundedBytes(message.raw, MAX_INBOUND_RAW_BYTES);
  if (raw === null) {
    outcome("rejected", "message exceeds inbound size limit");
    message.setReject("Message exceeds the PaperBoy inbound size limit.");
    return false;
  }

  const sinkhole = inboundSinkholeReasonFromPayload({ email: raw });
  if (sinkhole) {
    outcome("discarded", sinkhole);
    return false; // Bounces and auto-replies are accepted and dropped, as before.
  }

  try {
    const result = await receiveInboundEmail({
      envelopeRecipients: [recipient],
      payload: { email: raw },
      principal: { environment: "live", orgId },
    });
    const stored = !("discarded" in result);
    outcome(stored ? "stored" : "discarded");
    return stored;
  } catch (error) {
    if (error instanceof EmailError) {
      if (error.code === "ATTACHMENTS_TOO_LARGE") {
        outcome("rejected", "attachments_too_large");
        message.setReject("Message exceeds the PaperBoy inbound size limit.");
        return false;
      }
      if (error.code === "VALIDATION_ERROR") {
        outcome("rejected", "invalid_message");
        message.setReject("Message could not be accepted as valid RFC 822 mail.");
        return false;
      }
    }
    if (error instanceof DomainError) {
      outcome("rejected", error.code.toLowerCase());
      message.setReject("Unknown recipient.");
      return false;
    }
    outcome(
      "failed",
      error instanceof Error ? error.name : "unknown",
    );
    throw error;
  } finally {
    await flushJobDispatches();
  }
}
