import nodemailer, { type SendMailOptions } from "nodemailer";
import type SMTPTransport from "nodemailer/lib/smtp-transport";
import { mapCloudflareEmailEvent } from "@/lib/cloudflare-email-event-core";
import {
  buildSmtpMimeMessage,
  CLOUDFLARE_EMAIL_SMTP_MAX_BYTES,
} from "@/lib/email-delivery";
import { normalizeEmailAddress } from "@/lib/email-core";
import { parseFeedbackReport } from "@/lib/feedback-core";
import {
  defineOutboundProviderAdapter,
  OUTBOUND_PROVIDER_CATALOG,
  type LiveOutboundProvider,
  type OutboundProviderAdapter,
} from "@/lib/outbound-provider-core";
import {
  OutboundDeliveryError,
  smtpDeliveryError,
} from "@/lib/worker-core";

export const SMTP_TLS_MODES = [
  "required",
  "opportunistic",
  "disabled",
] as const;

export type SmtpTlsMode = (typeof SMTP_TLS_MODES)[number];

type SmtpSendResult = {
  accepted: unknown[];
  messageId?: unknown;
  rejected: unknown[];
};

type SmtpSendMailOptions = SendMailOptions & {
  dsn?: {
    id: string;
    notify: ("delay" | "failure")[];
    return: "headers";
  };
};

export type SmtpTransportClient = {
  close: () => void;
  sendMail: (options: SmtpSendMailOptions) => Promise<SmtpSendResult>;
  verify: () => Promise<true>;
};

type SmtpAdapterInput = {
  environment?: Readonly<Record<string, string | undefined>>;
  now?: () => Date;
  provider?: Extract<LiveOutboundProvider, "cloudflare-email" | "smtp">;
  transportFactory?: (
    options: SMTPTransport.Options,
  ) => SmtpTransportClient;
};

const PERMANENT_SMTP_ERROR_CODES = new Set(["EENVELOPE", "EMESSAGE", "ESTREAM"]);

// The server refused PaperBoy, not the email, so the email waits for a fix.
const SMTP_CREDENTIAL_ERROR_CODES = new Set(["EAUTH", "ENOAUTH", "EOAUTH2"]);
const SMTP_CREDENTIAL_RESPONSES = new Set([530, 534, 535, 538]);

function configurationError(message: string): Error {
  const error = new Error(message);
  error.name = "SmtpConfigurationError";
  return error;
}

function decodeCredential(value: string): string {
  let decoded: string;
  try {
    decoded = decodeURIComponent(value);
  } catch {
    throw configurationError("SMTP_URL contains invalid credentials.");
  }
  if (/[\u0000-\u001f\u007f]/.test(decoded)) {
    throw configurationError("SMTP_URL contains invalid credentials.");
  }
  return decoded;
}

function tlsMode(
  environment: Readonly<Record<string, string | undefined>>,
): SmtpTlsMode {
  const configured = environment.SMTP_TLS_MODE ?? "required";

  if (!SMTP_TLS_MODES.includes(configured as SmtpTlsMode)) {
    throw configurationError(
      "SMTP_TLS_MODE must be required, opportunistic, or disabled.",
    );
  }

  return configured as SmtpTlsMode;
}

export function configuredBounceAddress(
  environment: Readonly<Record<string, string | undefined>> = process.env,
): string | null {
  const configured = environment.PAPERBOY_BOUNCE_ADDRESS;

  if (configured === undefined) return null;

  const normalized = normalizeEmailAddress(configured);

  if (
    !normalized ||
    configured !== configured.trim() ||
    /[<>\u0000-\u001f\u007f]/.test(configured)
  ) {
    throw configurationError(
      "PAPERBOY_BOUNCE_ADDRESS must be one plain email address.",
    );
  }

  return normalized;
}

export function smtpTransportOptions(
  environment: Readonly<Record<string, string | undefined>> = process.env,
): SMTPTransport.Options {
  const configuredUrl = environment.SMTP_URL;

  if (
    !configuredUrl ||
    configuredUrl !== configuredUrl.trim() ||
    /[\u0000-\u001f\u007f]/.test(configuredUrl)
  ) {
    throw configurationError(
      "SMTP_URL must be a valid smtp:// or smtps:// URL.",
    );
  }

  let parsed: URL;

  try {
    parsed = new URL(configuredUrl);
  } catch {
    throw configurationError(
      "SMTP_URL must be a valid smtp:// or smtps:// URL.",
    );
  }

  if (parsed.protocol !== "smtp:" && parsed.protocol !== "smtps:") {
    throw configurationError("SMTP_URL must use smtp:// or smtps://.");
  }

  if (
    !parsed.hostname ||
    (parsed.pathname !== "" && parsed.pathname !== "/") ||
    parsed.search ||
    parsed.hash
  ) {
    throw configurationError(
      "SMTP_URL must contain only a host, optional port, and optional credentials.",
    );
  }

  const mode = tlsMode(environment);
  const secure = parsed.protocol === "smtps:";

  if (secure && mode !== "required") {
    throw configurationError(
      "smtps:// uses implicit TLS and requires SMTP_TLS_MODE=required.",
    );
  }

  const hasUsername = parsed.username.length > 0;
  const hasPassword = parsed.password.length > 0;

  if (hasUsername !== hasPassword) {
    throw configurationError(
      "SMTP_URL credentials must include both username and password.",
    );
  }

  const port = parsed.port
    ? Number(parsed.port)
    : secure
      ? 465
      : 587;

  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw configurationError("SMTP_URL contains an invalid port.");
  }

  const host = parsed.hostname.startsWith("[")
    ? parsed.hostname.slice(1, -1)
    : parsed.hostname;
  const options: SMTPTransport.Options = {
    connectionTimeout: 30_000,
    dnsTimeout: 15_000,
    greetingTimeout: 15_000,
    host,
    port,
    secure,
    socketTimeout: 120_000,
  };

  if (hasUsername && hasPassword) {
    options.auth = {
      pass: decodeCredential(parsed.password),
      user: decodeCredential(parsed.username),
    };
  }

  if (!secure) {
    if (mode === "required") {
      options.ignoreTLS = false;
      options.requireTLS = true;
    } else if (mode === "opportunistic") {
      options.ignoreTLS = false;
      options.opportunisticTLS = true;
      options.requireTLS = false;
    } else {
      options.ignoreTLS = true;
      options.requireTLS = false;
    }
  }

  return options;
}

function smtpError(error: unknown): OutboundDeliveryError {
  if (error && typeof error === "object") {
    const candidate = error as { code?: unknown; responseCode?: unknown };

    if (
      SMTP_CREDENTIAL_ERROR_CODES.has(String(candidate.code)) ||
      SMTP_CREDENTIAL_RESPONSES.has(Number(candidate.responseCode))
    ) {
      return new OutboundDeliveryError({
        code: "smtp_credentials_rejected",
        reason: "The SMTP server refused PaperBoy's username or password.",
        retryable: true,
      });
    }

    if (
      typeof candidate.responseCode === "number" &&
      Number.isInteger(candidate.responseCode)
    ) {
      return smtpDeliveryError(candidate.responseCode);
    }

    if (
      typeof candidate.code === "string" &&
      PERMANENT_SMTP_ERROR_CODES.has(candidate.code)
    ) {
      return new OutboundDeliveryError({
        code: "smtp_configuration_error",
        reason: "SMTP rejected the sender, recipient, or message.",
        retryable: false,
      });
    }
  }

  return new OutboundDeliveryError({
    code: "smtp_connection_error",
    reason: "SMTP connection failed before delivery completed.",
    retryable: true,
  });
}

/**
 * Create the SMTP or Cloudflare-over-SMTP adapter from explicit transport settings
 * (or process.env). Validate TLS/credentials before creating the transport; an
 * injected factory supports offline tests. Cloudflare keeps its own return path,
 * while SMTP may use a configured bounce address. Call close() to release it.
 */
export function createSmtpAdapter(
  input: SmtpAdapterInput = {},
): OutboundProviderAdapter & {
  close: () => void;
  verify: () => Promise<void>;
} {
  const options = smtpTransportOptions(input.environment);
  const transportFactory =
    input.transportFactory ??
    ((transportOptions: SMTPTransport.Options) =>
      nodemailer.createTransport(transportOptions) as SmtpTransportClient);
  const transport = transportFactory(options);
  const now = input.now ?? (() => new Date());
  const provider = input.provider ?? "smtp";
  const bounceAddress =
    provider === "cloudflare-email"
      ? null
      : configuredBounceAddress(input.environment);
  const verify = async () => {
    try {
      await transport.verify();
    } catch (error) {
      throw smtpError(error);
    }
  };

  return defineOutboundProviderAdapter({
    capabilities: OUTBOUND_PROVIDER_CATALOG[provider].capabilities,
    close() {
      transport.close();
    },
    async mapEvent({ payload, receivedAt }) {
      if (provider === "cloudflare-email") {
        return mapCloudflareEmailEvent({ payload, receivedAt });
      }
      if (!Buffer.isBuffer(payload)) {
        throw new TypeError("SMTP provider events must be raw report bytes.");
      }
      const report = await parseFeedbackReport(payload);
      return report.outcomes.map((outcome) => ({
        data: {
          classification: outcome.classification,
          ...(outcome.status === null ? {} : { status: outcome.status }),
        },
        messageId: outcome.messageId,
        occurredAt: receivedAt,
        type:
          outcome.classification === "complaint" ? "complained" : "bounced",
      }));
    },
    provider,
    /**
     * Send validated fields only for this adapter's live provider identity.
     * Deduplicate normalized To/CC/BCC envelope recipients while preserving MIME
     * fields and omitting BCC from DATA. Enforce Cloudflare's encoded size limit,
     * and treat partial recipient acceptance as permanent to avoid replaying mail
     * to accepted recipients. Return a safe receipt ID or null; transport failures
     * become OutboundDeliveryError retry decisions.
     */
    async send(message) {
      if (
        message.deliveryMode !== "live" ||
        message.provider !== provider
      ) {
        throw new OutboundDeliveryError({
          code: "adapter_mode_mismatch",
          reason: "The SMTP adapter accepts only its selected live provider.",
          retryable: false,
        });
      }

      const normalizedFrom = normalizeEmailAddress(message.from);
      const envelopeFrom = bounceAddress ?? normalizedFrom;
      // Nodemailer deduplicates the envelope before issuing RCPT TO. Compare
      // acceptance with that same set while preserving the original MIME fields.
      const envelopeTo = [
        ...new Set([
          ...message.to,
          ...(message.cc ?? []),
          ...(message.bcc ?? []),
        ].map(normalizeEmailAddress)),
      ];

      if (
        !normalizedFrom ||
        !envelopeFrom ||
        envelopeTo.length === 0 ||
        envelopeTo.some((address) => !address)
      ) {
        throw new OutboundDeliveryError({
          code: "invalid_envelope",
          reason: "The queued SMTP envelope is invalid.",
          retryable: false,
        });
      }

      const senderDomain = envelopeFrom.slice(envelopeFrom.lastIndexOf("@") + 1);
      const raw = await buildSmtpMimeMessage({
        ...message,
        date: now(),
        extraHeaders: { "X-PaperBoy-Message-ID": message.id },
        messageId: `<${message.id}@${senderDomain}>`,
      });
      if (
        provider === "cloudflare-email" &&
        raw.byteLength > CLOUDFLARE_EMAIL_SMTP_MAX_BYTES
      ) {
        throw new OutboundDeliveryError({
          code: "provider_message_too_large",
          reason: "Cloudflare Email messages must not exceed 5 MiB after MIME encoding.",
          retryable: false,
        });
      }

      try {
        const result = await transport.sendMail({
          disableFileAccess: true,
          disableUrlAccess: true,
          dsn: {
            id: message.id,
            notify: ["failure", "delay"],
            return: "headers",
          },
          envelope: {
            from: envelopeFrom,
            to: envelopeTo as string[],
          },
          raw,
        });

        const accepted = Array.isArray(result?.accepted) ? result.accepted : [];
        const rejected = Array.isArray(result?.rejected) ? result.rejected : [];
        if (rejected.length > 0 || accepted.length !== envelopeTo.length) {
          throw new OutboundDeliveryError({
            code: "smtp_recipient_rejected",
            reason: "SMTP rejected one or more recipients after accepting the message transaction.",
            retryable: false,
          });
        }
        const providerMessageId =
          typeof result?.messageId === "string" &&
          result.messageId.length > 0 &&
          result.messageId.length <= 1000 &&
          !/[\u0000-\u001f\u007f]/.test(result.messageId)
            ? result.messageId
            : null;
        return { providerMessageId };
      } catch (error) {
        if (error instanceof OutboundDeliveryError) {
          throw error;
        }
        throw smtpError(error);
      }
    },
    async testConnection() {
      await verify();
      return null;
    },
    verify,
  });
}
