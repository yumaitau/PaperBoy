import {
  assertCloudflareEmailLimits,
  DeliveryProviderError,
  type DeliveryMessage,
} from "@/lib/email-delivery";
import { parseMailbox } from "@/lib/email-core";
import { mapCloudflareEmailEvent } from "@/lib/cloudflare-email-event-core";
import {
  defineOutboundProviderAdapter,
  OUTBOUND_PROVIDER_CATALOG,
  type OutboundProviderAdapter,
} from "@/lib/outbound-provider-core";
import { OutboundDeliveryError } from "@/lib/worker-core";
import type {
  BindingAddress,
  BindingAttachment,
  CloudflareEmailBinding,
  CloudflareEmailBuilder,
} from "@/lib/workers-runtime";

/**
 * Cloudflare Email Service via the Workers `send_email` binding (`EMAIL`).
 * Uses the structured builder API, so no SMTP connection or API token is needed;
 * the binding signs and delivers from an onboarded sender domain.
 */

// Transient conditions: back off and retry. Everything else is permanent for
// this message (bad sender domain, suppressed or rejected recipient, invalid
// payload or headers) and retrying cannot help.
const RETRYABLE_CODES = new Set([
  "E_DAILY_LIMIT_EXCEEDED",
  "E_INTERNAL_SERVER_ERROR",
  "E_NOT_READY",
  "E_RATE_LIMIT_EXCEEDED",
  "E_SERVICE_UNAVAILABLE",
]);

const QUOTA_CODES = new Set(["E_DAILY_LIMIT_EXCEEDED", "E_RATE_LIMIT_EXCEEDED"]);

const DAILY_LIMIT_RETRY_MS = 60 * 60 * 1000;
const RATE_LIMIT_RETRY_MS = 60 * 1000;

export function cloudflareEmailDeliveryError(
  error: unknown,
  now: Date,
): OutboundDeliveryError {
  const code =
    error && typeof error === "object" && typeof (error as { code?: unknown }).code === "string"
      ? (error as { code: string }).code
      : null;

  if (!code || !/^E_[A-Z0-9_]{1,64}$/.test(code)) {
    // No provider code: the binding call itself failed (network, runtime).
    return new OutboundDeliveryError({
      code: "cloudflare_email_unavailable",
      reason: "Cloudflare Email Service could not be reached before delivery completed.",
      retryable: true,
    });
  }

  const providerCode = `cloudflare_${code.toLowerCase()}`;
  if (QUOTA_CODES.has(code)) {
    // Quota throttling is not the message's fault, so it keeps its attempt.
    return new OutboundDeliveryError({
      code: providerCode,
      consumeAttempt: false,
      reason:
        code === "E_DAILY_LIMIT_EXCEEDED"
          ? "Cloudflare Email Service daily sending limit reached."
          : "Cloudflare Email Service rate limit reached.",
      retryAt: new Date(
        now.getTime() +
          (code === "E_DAILY_LIMIT_EXCEEDED" ? DAILY_LIMIT_RETRY_MS : RATE_LIMIT_RETRY_MS),
      ),
      retryable: true,
    });
  }
  if (RETRYABLE_CODES.has(code)) {
    return new OutboundDeliveryError({
      code: providerCode,
      reason: "Cloudflare Email Service could not accept the message temporarily.",
      retryable: true,
    });
  }
  return new OutboundDeliveryError({
    code: providerCode,
    reason:
      code === "E_RECIPIENT_SUPPRESSED"
        ? "Cloudflare Email Service suppressed a recipient after a prior bounce or complaint."
        : code === "E_SENDER_DOMAIN_NOT_CONFIGURED" ||
            code === "E_SENDER_NOT_VERIFIED" ||
            code === "E_SENDER_DOMAIN_NOT_AVAILABLE"
          ? "Cloudflare Email Service is not configured to send from this domain."
          : code.startsWith("E_HEADER")
            ? "Cloudflare Email Service rejected a custom header. It takes X- headers and a fixed list of others, such as List-Unsubscribe and In-Reply-To."
            : "Cloudflare Email Service rejected the message.",
    retryable: false,
  });
}

function bindingAddress(value: string): BindingAddress {
  const mailbox = parseMailbox(value);
  if (!mailbox) return value;
  return mailbox.name === null
    ? mailbox.address
    : { email: mailbox.address, name: mailbox.name };
}

/**
 * Map PaperBoy's validated delivery fields onto the binding's builder. Attachment
 * bytes pass through as Buffers (ArrayBufferViews), never Base64.
 */
export function cloudflareEmailBuilder(
  message: DeliveryMessage,
  extraHeaders: Record<string, string> = {},
): CloudflareEmailBuilder {
  const extraHeaderNames = new Set(
    Object.keys(extraHeaders).map((name) => name.toLowerCase()),
  );
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(message.headers ?? {})) {
    if (!extraHeaderNames.has(name.toLowerCase())) {
      Object.defineProperty(headers, name, {
        configurable: true,
        enumerable: true,
        value,
        writable: true,
      });
    }
  }
  for (const [name, value] of Object.entries(extraHeaders)) {
    Object.defineProperty(headers, name, {
      configurable: true,
      enumerable: true,
      value,
      writable: true,
    });
  }
  return {
    ...(message.attachments.length > 0
      ? {
          attachments: message.attachments.map((attachment): BindingAttachment =>
            attachment.contentId
              ? {
                  content: attachment.content,
                  contentId: attachment.contentId,
                  disposition: "inline",
                  filename: attachment.filename,
                  type: attachment.contentType,
                }
              : {
                  content: attachment.content,
                  disposition: "attachment",
                  filename: attachment.filename,
                  type: attachment.contentType,
                },
          ),
        }
      : {}),
    ...(message.bcc && message.bcc.length > 0 ? { bcc: message.bcc.map(bindingAddress) } : {}),
    ...(message.cc && message.cc.length > 0 ? { cc: message.cc.map(bindingAddress) } : {}),
    from: bindingAddress(message.from),
    ...(Object.keys(headers).length > 0 ? { headers } : {}),
    ...(message.html === null ? {} : { html: message.html }),
    // The binding takes a single Reply-To address.
    ...(message.replyTo && message.replyTo.length > 0
      ? { replyTo: bindingAddress(message.replyTo[0]) }
      : {}),
    subject: message.subject,
    ...(message.text === null ? {} : { text: message.text }),
    to: message.to.map(bindingAddress),
  };
}

/**
 * Create the Cloudflare Email Service adapter over a `send_email` binding.
 * Validation reuses `assertCloudflareEmailLimits`, the check behind
 * `prepareCloudflareEmailMessage` (25 MiB total, 50 recipients); provider error codes become retryable or permanent
 * `OutboundDeliveryError`s. `mapEvent` handles Cloudflare's email.sending events.
 */
export function createCloudflareEmailAdapter(input: {
  binding: CloudflareEmailBinding;
  now?: () => Date;
  /** Sender domains onboarded in Cloudflare Email Sending (operator-configured). */
  senderDomains?: readonly string[];
}): OutboundProviderAdapter {
  const now = input.now ?? (() => new Date());

  return defineOutboundProviderAdapter({
    capabilities: OUTBOUND_PROVIDER_CATALOG["cloudflare-email"].capabilities,
    async mapEvent({ payload, receivedAt }) {
      return mapCloudflareEmailEvent({ payload, receivedAt });
    },
    provider: "cloudflare-email",
    async send(message) {
      if (message.deliveryMode !== "live" || message.provider !== "cloudflare-email") {
        throw new OutboundDeliveryError({
          code: "adapter_mode_mismatch",
          reason: "The Cloudflare Email adapter accepts only live cloudflare-email messages.",
          retryable: false,
        });
      }

      try {
        assertCloudflareEmailLimits(message);
      } catch (error) {
        if (error instanceof DeliveryProviderError) {
          throw new OutboundDeliveryError(
            error.code === "TOO_MANY_RECIPIENTS"
              ? {
                  code: "provider_too_many_recipients",
                  reason: "Cloudflare Email allows at most 50 recipients across to, cc and bcc.",
                  retryable: false,
                }
              : {
                  code: "provider_message_too_large",
                  reason: "Cloudflare Email messages must not exceed 25 MiB in total.",
                  retryable: false,
                },
          );
        }
        throw error;
      }

      let result: { messageId?: unknown };
      try {
        result = await input.binding.send(
          cloudflareEmailBuilder(message, { "X-PaperBoy-Message-ID": message.id }),
        );
      } catch (error) {
        throw cloudflareEmailDeliveryError(error, now());
      }

      const providerMessageId =
        typeof result?.messageId === "string" &&
        result.messageId.length > 0 &&
        result.messageId.length <= 1000 &&
        !/[\u0000-\u001f\u007f]/.test(result.messageId)
          ? result.messageId
          : null;
      return { providerMessageId };
    },
    async testConnection() {
      // The binding has no side-effect-free probe. Like SES identities, the
      // sender domains are provider-managed: report the operator-configured
      // list of domains onboarded in Cloudflare Email Sending. Cloudflare still
      // rejects any From domain that is not actually onboarded.
      const verifiedDomains = [...(input.senderDomains ?? [])];
      return {
        accountMode: "production",
        region: "global",
        sendingEnabled: verifiedDomains.length > 0,
        verifiedDomains,
      };
    },
  });
}
