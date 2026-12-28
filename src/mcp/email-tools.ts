import { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import type { ApiKeyPrincipal } from "@/lib/api-key-auth";
import { AttachmentStorageError } from "@/lib/attachment-storage";
import { AuthorizationError } from "@/lib/authorization";
import { DomainError } from "@/lib/domain-core";
import {
  MAX_RECIPIENTS,
  CONTENT_ID_PATTERN,
  EmailError,
  HEADER_NAME_PATTERN,
  MAX_ATTACHMENT_BYTES,
  MAX_CONTENT_ID_LENGTH,
  MAX_HEADERS,
  MAX_HEADER_NAME_LENGTH,
  MAX_HEADER_VALUE_LENGTH,
  RESERVED_HEADER_NAMES,
} from "@/lib/email-core";
import type {
  QueuedMessageBatchItem,
  QueuedMessageRecord,
} from "@/lib/messages";
import { MessageStatusError } from "@/lib/message-status-core";
import { OpenTrackingConfigurationError } from "@/lib/open-tracking-core";
import {
  OutboundProviderConfigurationError,
  providerConfigurationErrorMessage,
} from "@/lib/outbound-provider-configuration";
import {
  RateLimitConfigurationError,
  RateLimitError,
} from "@/lib/rate-limit-core";
import { ShareConfigurationError } from "@/lib/share-links";
import { TemplateError } from "@/lib/template-core";
import { protocolTimestamp } from "@/lib/time";
import { PAPERBOY_MCP_SCHEMA_VERSION } from "@/mcp/contract";
import { issueText } from "@/mcp/issue-text";

export const PAPERBOY_EMAIL_MCP_TOOL_NAMES = [
  "paperboy_send_email",
  "paperboy_send_email_batch",
  "paperboy_share_email",
  "paperboy_list_email_attachments",
  "paperboy_get_email_attachment",
  "paperboy_get_email_metrics",
] as const;

export const PAPERBOY_EMAIL_MCP_TOOL_DEFINITIONS = [
  {
    description:
      "Validate and queue one transactional email for the authenticated organization and API-key environment. Optional idempotencyKey replay protection is scoped to that API key for 24 hours.",
    mutating: true,
    name: PAPERBOY_EMAIL_MCP_TOOL_NAMES[0],
    schemaVersion: PAPERBOY_MCP_SCHEMA_VERSION,
  },
  {
    description:
      "Validate and queue up to 100 transactional emails, preserving input order. One malformed email, such as without a subject or with too many recipients, refuses the whole call before anything is queued. What only shows when queueing, such as an invalid or suppressed address or a rate limit, is reported per item.",
    mutating: true,
    name: PAPERBOY_EMAIL_MCP_TOOL_NAMES[1],
    schemaVersion: PAPERBOY_MCP_SCHEMA_VERSION,
  },
  {
    description:
      "Create an expiring shareable link for one sent email. Links last up to 48 hours.",
    mutating: true,
    name: PAPERBOY_EMAIL_MCP_TOOL_NAMES[2],
    schemaVersion: PAPERBOY_MCP_SCHEMA_VERSION,
  },
  {
    description: "List one sent email's attachments with signed download URLs.",
    mutating: false,
    name: PAPERBOY_EMAIL_MCP_TOOL_NAMES[3],
    schemaVersion: PAPERBOY_MCP_SCHEMA_VERSION,
  },
  {
    description: "Get one sent email attachment with a signed download URL.",
    mutating: false,
    name: PAPERBOY_EMAIL_MCP_TOOL_NAMES[4],
    schemaVersion: PAPERBOY_MCP_SCHEMA_VERSION,
  },
  {
    description:
      "Aggregate account email metrics with optional period, domain, email, and broadcast breakdowns.",
    mutating: false,
    name: PAPERBOY_EMAIL_MCP_TOOL_NAMES[5],
    schemaVersion: PAPERBOY_MCP_SCHEMA_VERSION,
  },
] as const;

export type PaperBoyMcpEmailServices = {
  queue: (
    principal: ApiKeyPrincipal,
    payload: unknown,
    idempotencyKey?: unknown,
  ) => Promise<QueuedMessageRecord>;
  queueBatch: (
    principal: ApiKeyPrincipal,
    payloads: unknown[],
    idempotencyKey?: unknown,
  ) => Promise<QueuedMessageBatchItem[]>;
  share: (
    principal: ApiKeyPrincipal,
    messageId: string,
    input: { expiresIn?: unknown; origin: string },
  ) => Promise<{ expiresAt: Date; id: string; url: string }>;
  listAttachments: (
    principal: ApiKeyPrincipal,
    messageId: string,
  ) => Promise<McpAttachmentRecord[]>;
  getAttachment: (
    principal: ApiKeyPrincipal,
    messageId: string,
    attachmentId: string,
  ) => Promise<McpAttachmentRecord>;
  attachmentDownloadUrl: (
    principal: ApiKeyPrincipal,
    messageId: string,
    attachmentId: string,
    origin: string,
  ) => Promise<{ expiresAt: Date; url: string }>;
  signAttachmentDownloadUrl?: (
    messageId: string,
    attachmentId: string,
    origin: string,
  ) => { expiresAt: Date; url: string };
  metrics: (
    principal: ApiKeyPrincipal,
    query: Record<string, string>,
  ) => Promise<McpMetricsResult>;
};

export type McpAttachmentRecord = {
  byteSize: number;
  contentId: string | null;
  contentType: string;
  createdAt: Date;
  filename: string;
  id: string;
  messageId: string;
};

export type McpMetricsResult = {
  data: { data: { metric: string; value: number }[]; dimensions: Record<string, string | null> }[];
  endDate: Date;
  granularity: string;
  startDate: Date;
  timezone: string;
  totals: Record<string, number>;
};

const address = z.string().min(1).max(320);
const tag = z
  .object({
    name: z.string().min(1).max(256),
    value: z.string().min(1).max(256),
  })
  .strict();
const attachment = z
  .object({
    content: z
      .string()
      .min(1)
      .max(Math.ceil(MAX_ATTACHMENT_BYTES / 3) * 4),
    content_id: z
      .string()
      .min(1)
      .refine((value) => [...value].length <= MAX_CONTENT_ID_LENGTH, {
        message: `Must contain at most ${MAX_CONTENT_ID_LENGTH} characters.`,
      })
      // JSON Schema string lengths count Unicode code points, not UTF-16 units.
      .meta({ maxLength: MAX_CONTENT_ID_LENGTH })
      .regex(CONTENT_ID_PATTERN)
      .optional(),
    content_type: z
      .string()
      .min(3)
      .max(127)
      .regex(/^[A-Z0-9!#$&^_.+-]+\/[A-Z0-9!#$&^_.+-]+$/i)
      .optional()
      .describe("Derived from the filename when omitted."),
    filename: z.string().min(1).max(255),
  })
  .strict();
// JSON Schema patterns cannot carry an /i flag. Explicit ASCII case pairs
// preserve the runtime's case-insensitive rule in the advertised MCP schema.
const caseInsensitiveHeaderPattern = (name: string) =>
  name.replace(/[a-z]/g, (letter) => `[${letter}${letter.toUpperCase()}]`);
const customHeaderNamePattern = new RegExp(
  `^(?!(?:${[...RESERVED_HEADER_NAMES].map(caseInsensitiveHeaderPattern).join("|")})$)(?!${caseInsensitiveHeaderPattern("x-paperboy-")})`,
);
const headerValue = z.string()
  .min(1)
  .regex(/^[^\r\n]*$/)
  // JSON Schema maxLength counts Unicode code points, unlike Zod's .max().
  .refine((value) => [...value].length <= MAX_HEADER_VALUE_LENGTH, {
    message: `Must contain at most ${MAX_HEADER_VALUE_LENGTH} characters.`,
  })
  .meta({ maxLength: MAX_HEADER_VALUE_LENGTH });
const headers = z
  .preprocess(
    (value, context) => {
      // Check raw JSON properties before z.record skips an own __proto__ key.
      if (
        value !== null &&
        typeof value === "object" &&
        !Array.isArray(value)
      ) {
        if (Object.keys(value).length > MAX_HEADERS) {
          context.addIssue({
            code: "custom",
            message: `Must contain at most ${MAX_HEADERS} headers.`,
          });
          return z.NEVER;
        }
        for (const [name, rawValue] of Object.entries(value)) {
          const result = headerValue.safeParse(rawValue);
          if (!result.success) {
            for (const issue of result.error.issues) {
              context.addIssue({ ...issue, path: [name, ...issue.path] });
            }
          }
        }
      }
      return value;
    },
    z.record(
      z.string()
        .min(1)
        .max(MAX_HEADER_NAME_LENGTH)
        .regex(HEADER_NAME_PATTERN)
        .regex(customHeaderNamePattern),
      headerValue,
    ),
  )
  // Custom checks are not emitted as JSON Schema constraints.
  .meta({ maxProperties: MAX_HEADERS })
  .optional();
const scheduledAt = z.iso.datetime({ offset: true }).optional();

const templateData = z.record(z.string(), z.unknown());
const recipientLimitDescription =
  "Provide at most 50 recipients across to, cc, and bcc combined. A single address counts as one recipient; reply_to addresses are excluded.";

function validateRecipientCount(
  value: { to: string | string[]; cc?: string | string[]; bcc?: string | string[] },
  context: z.core.$RefinementCtx,
) {
  const count = (recipients: string | string[] | undefined) =>
    Array.isArray(recipients) ? recipients.length : recipients === undefined ? 0 : 1;

  if (count(value.to) + count(value.cc) + count(value.bcc) > MAX_RECIPIENTS) {
    context.addIssue({
      code: "custom",
      message: `Provide at most ${MAX_RECIPIENTS} recipients across to, cc, and bcc.`,
      path: ["to"],
    });
  }
}

function validateSendMode(
  value: {
    data?: Record<string, unknown>;
    html?: string;
    subject?: string;
    template_id?: string;
    text?: string;
  },
  context: z.core.$RefinementCtx,
) {
  if (value.template_id) {
    for (const field of ["subject", "html", "text"] as const) {
      if (value[field] !== undefined) {
        context.addIssue({
          code: "custom",
          message: "Do not combine inline content with template_id.",
          path: [field],
        });
      }
    }

    return;
  }

  if (!value.subject) {
    context.addIssue({
      code: "custom",
      message: "Provide subject for an inline email.",
      path: ["subject"],
    });
  }

  if (value.data !== undefined) {
    context.addIssue({
      code: "custom",
      message: "Provide template_id when sending template data.",
      path: ["data"],
    });
  }
}

const sendEmailPayloadSchema = z
  .object({
    bcc: z.union([address, z.array(address).min(1).max(MAX_RECIPIENTS)]).optional(),
    cc: z.union([address, z.array(address).min(1).max(MAX_RECIPIENTS)]).optional(),
    data: templateData.optional(),
    from: address,
    headers,
    html: z.string().max(2 * 1024 * 1024).optional(),
    reply_to: z.union([address, z.array(address).min(1).max(MAX_RECIPIENTS)]).optional(),
    scheduled_at: scheduledAt,
    subject: z.string().min(1).max(998).optional(),
    tags: z.array(tag).max(75).optional(),
    template_id: z.string().uuid().optional(),
    text: z.string().max(2 * 1024 * 1024).optional(),
    to: z.union([address, z.array(address).min(1).max(MAX_RECIPIENTS)]),
  })
  .strict()
  .superRefine(validateSendMode)
  .superRefine(validateRecipientCount)
  .describe(recipientLimitDescription);

const sendEmailInputSchema = z
  .object({
    attachments: z.array(attachment).max(100).optional(),
    bcc: z.union([address, z.array(address).min(1).max(MAX_RECIPIENTS)]).optional(),
    cc: z.union([address, z.array(address).min(1).max(MAX_RECIPIENTS)]).optional(),
    data: templateData.optional(),
    from: address,
    headers,
    html: z.string().max(2 * 1024 * 1024).optional(),
    reply_to: z.union([address, z.array(address).min(1).max(MAX_RECIPIENTS)]).optional(),
    idempotencyKey: z
      .string()
      .min(1)
      .max(256)
      .regex(/^[\x21-\x7e]+$/)
      .describe(
        "API-key-scoped for 24 hours; an identical replay returns the original message without provider resubmission.",
      )
      .optional(),
    scheduled_at: scheduledAt,
    subject: z.string().min(1).max(998).optional(),
    tags: z.array(tag).max(75).optional(),
    template_id: z.string().uuid().optional(),
    text: z.string().max(2 * 1024 * 1024).optional(),
    to: z.union([address, z.array(address).min(1).max(MAX_RECIPIENTS)]),
  })
  .strict()
  .superRefine(validateSendMode)
  .superRefine(validateRecipientCount)
  .describe(recipientLimitDescription);

const sendEmailBatchInputSchema = z
  .object({
    emails: z.array(sendEmailPayloadSchema).min(1).max(100),
    idempotencyKey: z
      .string()
      .regex(/^[\x21-\x7e]{1,256}$/)
      .describe(
        "API-key-scoped for 24 hours. Sending the same list again with it returns what was accepted and queues only what was not.",
      )
      .optional(),
  })
  .strict();

const queuedEmailOutputShape = {
  deliveryMode: z.enum(["live", "test-sink"]),
  environment: z.enum(["live", "test"]),
  id: z.string().uuid(),
  queuedAt: z.iso.datetime({ offset: true }),
  provider: z.enum([
    "smtp",
    "cloudflare-email",
    "aws-ses",
    "azure-email",
    "test-sink",
  ]),
  replayed: z.boolean(),
  status: z.enum(["queued", "sending", "sent", "failed", "cancelled"]),
};

const sendEmailOutputSchema = z.object({
  deliveryMode: queuedEmailOutputShape.deliveryMode,
  environment: queuedEmailOutputShape.environment,
  id: queuedEmailOutputShape.id,
  protocolTimeZone: z.literal("UTC"),
  queuedAt: queuedEmailOutputShape.queuedAt,
  provider: queuedEmailOutputShape.provider,
  replayed: queuedEmailOutputShape.replayed,
  schemaVersion: z.literal(PAPERBOY_MCP_SCHEMA_VERSION),
  status: queuedEmailOutputShape.status,
});

const sendEmailBatchOutputSchema = z.object({
  data: z.array(
    z.union([
      z.object({
        ...queuedEmailOutputShape,
        index: z.number().int().min(0).max(99),
      }),
      z.object({
        error: z.object({
          code: z.string(),
          environment: z.enum(["live", "test"]).optional(),
          fields: z
            .array(z.object({ field: z.string(), message: z.string() }))
            .optional(),
          limit: z.number().int().positive().optional(),
          message: z.string(),
          provider: z.string().optional(),
          retryAfterSeconds: z.number().int().positive().optional(),
        }),
        index: z.number().int().min(0).max(99),
      }),
    ]),
  ),
  protocolTimeZone: z.literal("UTC"),
  schemaVersion: z.literal(PAPERBOY_MCP_SCHEMA_VERSION),
});

function unauthorizedResult() {
  return {
    content: [
      {
        text: "Authorization failed. Reconnect with a valid PaperBoy API key.",
        type: "text" as const,
      },
    ],
    isError: true,
  };
}

function errorDetails(error: unknown) {
  let details: {
    code: string;
    environment?: "live" | "test";
    fields?: { field: string; message: string }[];
    limit?: number;
    message: string;
    provider?: string;
    retryAfterSeconds?: number;
  } = {
    code: "internal_error",
    message: "The email could not be queued.",
  };

  if (error instanceof RateLimitError) {
    details = {
      code: "rate_limit_exceeded",
      environment: error.environment,
      limit: error.limit,
      message: `This organization reached its ${error.environment} send limit. Retry after ${error.retryAfterSeconds} seconds.`,
      retryAfterSeconds: error.retryAfterSeconds,
    };
  } else if (error instanceof RateLimitConfigurationError) {
    details = {
      code: "rate_limit_unavailable",
      message:
        "The operator must correct PaperBoy's live and test rate-limit configuration.",
    };
  } else if (error instanceof OpenTrackingConfigurationError) {
    details = {
      code: "open_tracking_unavailable",
      message:
        "The operator must configure PaperBoy's public URL and dedicated open-tracking signing key.",
    };
  } else if (error instanceof OutboundProviderConfigurationError) {
    details = {
      code:
        error.code === "CREDENTIALS_MISSING"
          ? "provider_credentials_missing"
          : error.code === "ADAPTER_UNAVAILABLE"
            ? "provider_adapter_unavailable"
            : error.code === "CONNECTION_FAILED"
              ? "provider_connection_failed"
              : "provider_configuration_invalid",
      message: providerConfigurationErrorMessage(error),
      provider: error.provider,
    };
  } else if (error instanceof EmailError) {
    details =
      error.code === "RECIPIENT_SUPPRESSED"
        ? {
            code: "recipient_suppressed",
            fields: error.issues,
            message:
              "One or more recipients are suppressed after a bounce, complaint, or operator action.",
          }
        : error.code === "ATTACHMENTS_TOO_LARGE"
        ? {
            code: "attachment_size_exceeded",
            fields: [
              {
                field: "attachments",
                message: "Attachments must total at most 10 MiB.",
              },
            ],
            message: "Reduce the attachment size and try again.",
          }
        : error.code === "IDEMPOTENCY_CONFLICT"
        ? {
            code: "idempotency_conflict",
            message:
              "This idempotency key was already used with a different request.",
          }
        : {
            code: "validation_error",
            fields: error.issues,
            message: "Correct the invalid email fields and try again.",
        };
  } else if (error instanceof TemplateError) {
    if (error.code === "MEMBERSHIP_REQUIRED") {
      details = {
        code: "membership_required",
        message: "Create a new API key from a current organization member.",
      };
    } else if (error.code === "TEMPLATE_NOT_FOUND") {
      details = {
        code: "template_not_found",
        message: "No template with that ID exists in this organization.",
      };
    } else if (error.code === "TEMPLATE_NOT_PUBLISHED") {
      details = {
        code: "template_not_published",
        message:
          "Publish the template before sending with it. Draft templates cannot send.",
      };
    } else if (error.code === "MISSING_REQUIRED_VARIABLES") {
      details = {
        code: "missing_template_variables",
        fields: error.issues,
        message: "Provide every required template variable and try again.",
      };
    } else {
      details = {
        code: "validation_error",
        fields: error.issues,
        message: "Correct the invalid template fields and try again.",
      };
    }
  } else if (error instanceof DomainError) {
    details =
      error.code === "INVALID_DOMAIN"
        ? {
            code: "invalid_from_domain",
            message: "The From address must use a valid sending domain.",
          }
        : error.code === "MEMBERSHIP_REQUIRED"
          ? {
              code: "membership_required",
              message:
                "Create a new API key from a current organization member.",
            }
          : error.code === "DNS_CONFIGURATION_INVALID"
            ? {
                code: "dns_configuration_invalid",
                message:
                  "The PaperBoy operator must correct PAPERBOY_SPF_RECORD.",
              }
            : {
                code: "domain_not_verified",
                message:
                  "Verify the From domain before sending with a live API key.",
              };
  } else if (error instanceof AttachmentStorageError) {
    details = {
      code: "attachment_storage_unavailable",
      message:
        "Attachment storage is unavailable. Ask the PaperBoy operator to check its private storage configuration.",
    };
  } else if (error instanceof MessageStatusError) {
    details =
      error.code === "MESSAGE_NOT_FOUND"
        ? {
            code: "message_not_found",
            message: "No email or attachment with that ID exists in this organization.",
          }
        : {
            code: "membership_required",
            message: "Create a new API key from a current organization member.",
          };
  } else if (error instanceof ShareConfigurationError) {
    details = {
      code: "share_unavailable",
      message:
        "Share link signing is unavailable. Ask the PaperBoy operator to check PAPERBOY_SHARE_SIGNING_KEY.",
    };
  } else if (
    error instanceof Error &&
    error.name === "EmailMetricsError" &&
    "code" in error
  ) {
    const metricsError = error as Error & {
      code?: string;
      issues?: { field: string; message: string }[];
    };
    details =
      metricsError.code === "MEMBERSHIP_REQUIRED"
        ? {
            code: "membership_required",
            message: "Create a new API key from a current organization member.",
          }
        : {
            code: "validation_error",
            fields: Array.isArray(metricsError.issues) ? metricsError.issues : [],
            message: "Correct the invalid metrics fields and try again.",
          };
  } else if (error instanceof AuthorizationError) {
    details = {
      code: "forbidden",
      message:
        error.permission === "messages.send"
          ? "This API key is not granted the messages.send scope required to send email."
          : `The API key or creator's current role does not grant ${error.permission}.`,
    };
  } else {
    console.error("PaperBoy MCP email operation failed.");
  }

  return details;
}

function errorResult(error: unknown) {
  const details = errorDetails(error);

  return {
    content: [
      {
        text: [details.message, issueText(details.fields, "")].filter(Boolean).join("\n"),
        type: "text" as const,
      },
    ],
    isError: true,
  };
}

function queuedOutput(message: QueuedMessageRecord) {
  return {
    deliveryMode: message.deliveryMode,
    environment: message.environment,
    id: message.id,
    queuedAt: protocolTimestamp(message.createdAt),
    provider: message.provider,
    replayed: message.replayed,
    status: message.status,
  };
}

export function registerPaperBoyEmailTools(input: {
  authorize: () => Promise<ApiKeyPrincipal | null>;
  now?: () => Date;
  server: McpServer;
  services: PaperBoyMcpEmailServices;
}) {
  const now = input.now ?? (() => new Date());
  input.server.registerTool(
    PAPERBOY_EMAIL_MCP_TOOL_NAMES[0],
    {
      annotations: {
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
        readOnlyHint: false,
      },
      description: PAPERBOY_EMAIL_MCP_TOOL_DEFINITIONS[0].description,
      inputSchema: sendEmailInputSchema,
      outputSchema: sendEmailOutputSchema,
      title: "Queue a PaperBoy email",
      _meta: { "paperboy/schemaVersion": PAPERBOY_MCP_SCHEMA_VERSION },
    },
    async ({ idempotencyKey, ...payload }) => {
      try {
        const principal = await input.authorize();
        if (!principal) {
          return unauthorizedResult();
        }
        const message = await input.services.queue(
          principal,
          payload,
          idempotencyKey,
        );
        const output = {
          ...queuedOutput(message),
          protocolTimeZone: "UTC" as const,
          schemaVersion: PAPERBOY_MCP_SCHEMA_VERSION,
        };

        return {
          content: [
            { text: JSON.stringify(output, null, 2), type: "text" as const },
          ],
          structuredContent: output,
        };
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  input.server.registerTool(
    PAPERBOY_EMAIL_MCP_TOOL_NAMES[1],
    {
      annotations: {
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
        readOnlyHint: false,
      },
      description: PAPERBOY_EMAIL_MCP_TOOL_DEFINITIONS[1].description,
      inputSchema: sendEmailBatchInputSchema,
      outputSchema: sendEmailBatchOutputSchema,
      title: "Queue a PaperBoy email batch",
      _meta: { "paperboy/schemaVersion": PAPERBOY_MCP_SCHEMA_VERSION },
    },
    async ({ emails, idempotencyKey }) => {
      try {
        const principal = await input.authorize();
        if (!principal) {
          return unauthorizedResult();
        }
        const batch = await input.services.queueBatch(principal, emails, idempotencyKey);
        const output = {
          data: batch.map((item, index) =>
            item.ok
              ? { ...queuedOutput(item.message), index }
              : { error: errorDetails(item.error), index },
          ),
          protocolTimeZone: "UTC" as const,
          schemaVersion: PAPERBOY_MCP_SCHEMA_VERSION,
        };

        return {
          content: [
            { text: JSON.stringify(output, null, 2), type: "text" as const },
          ],
          structuredContent: output,
        };
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  const metadata = () => ({
    observedAt: protocolTimestamp(now()),
    protocolTimeZone: "UTC" as const,
    schemaVersion: PAPERBOY_MCP_SCHEMA_VERSION,
  });

  function successResult(output: Record<string, unknown>) {
    return {
      content: [{ text: JSON.stringify(output, null, 2), type: "text" as const }],
      structuredContent: output,
    };
  }

  const attachmentSchema = z.object({
    contentId: z.string().nullable(),
    contentType: z.string(),
    downloadUrl: z.string(),
    filename: z.string(),
    id: z.string().uuid(),
  });

  const shareOutputSchema = z.object({
    expiresAt: z.iso.datetime({ offset: true }),
    id: z.string().uuid(),
    observedAt: z.iso.datetime({ offset: true }),
    protocolTimeZone: z.literal("UTC"),
    schemaVersion: z.literal(PAPERBOY_MCP_SCHEMA_VERSION),
    url: z.string(),
  });

  const attachmentsOutputSchema = z.object({
    attachments: z.array(attachmentSchema),
    observedAt: z.iso.datetime({ offset: true }),
    protocolTimeZone: z.literal("UTC"),
    schemaVersion: z.literal(PAPERBOY_MCP_SCHEMA_VERSION),
  });

  const attachmentOutputSchema = z.object({
    attachment: attachmentSchema,
    observedAt: z.iso.datetime({ offset: true }),
    protocolTimeZone: z.literal("UTC"),
    schemaVersion: z.literal(PAPERBOY_MCP_SCHEMA_VERSION),
  });

  const metricsOutputSchema = z.object({
    data: z.array(
      z.object({
        data: z.array(
          z.object({ metric: z.string(), value: z.number() }),
        ),
        dimensions: z.record(z.string(), z.string().nullable()),
      }),
    ),
    endDate: z.iso.datetime({ offset: true }),
    granularity: z.string(),
    observedAt: z.iso.datetime({ offset: true }),
    protocolTimeZone: z.literal("UTC"),
    schemaVersion: z.literal(PAPERBOY_MCP_SCHEMA_VERSION),
    startDate: z.iso.datetime({ offset: true }),
    timezone: z.string(),
    totals: z.record(z.string(), z.number()),
  });

  const messageIdInput = z.object({ messageId: z.string().uuid() }).strict();

  async function attachmentOutput(
    principal: ApiKeyPrincipal,
    messageId: string,
    attachment: McpAttachmentRecord,
    origin = publicOrigin(),
  ) {
    const download = input.services.signAttachmentDownloadUrl
      ? input.services.signAttachmentDownloadUrl(
          messageId,
          attachment.id,
          origin,
        )
      : await input.services.attachmentDownloadUrl(
          principal,
          messageId,
          attachment.id,
          origin,
        );
    return {
      contentId: attachment.contentId,
      contentType: attachment.contentType,
      downloadUrl: download.url,
      filename: attachment.filename,
      id: attachment.id,
    };
  }

  input.server.registerTool(
    PAPERBOY_EMAIL_MCP_TOOL_NAMES[2],
    {
      annotations: {
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
        readOnlyHint: false,
      },
      description: PAPERBOY_EMAIL_MCP_TOOL_DEFINITIONS[2].description,
      inputSchema: z
        .object({
          expiresIn: z.string().min(1).max(32).optional(),
          messageId: z.string().uuid(),
        })
        .strict(),
      outputSchema: shareOutputSchema,
      title: "Share a PaperBoy email",
      _meta: { "paperboy/schemaVersion": PAPERBOY_MCP_SCHEMA_VERSION },
    },
    async ({ expiresIn, messageId }: { expiresIn?: string; messageId: string }) => {
      try {
        const principal = await input.authorize();
        if (!principal) return unauthorizedResult();
        const shared = await input.services.share(principal, messageId, {
          expiresIn,
          origin: publicOrigin(),
        });
        return successResult({
          ...metadata(),
          expiresAt: protocolTimestamp(shared.expiresAt),
          id: shared.id,
          url: shared.url,
        });
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  input.server.registerTool(
    PAPERBOY_EMAIL_MCP_TOOL_NAMES[3],
    {
      annotations: {
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
        readOnlyHint: true,
      },
      description: PAPERBOY_EMAIL_MCP_TOOL_DEFINITIONS[3].description,
      inputSchema: messageIdInput,
      outputSchema: attachmentsOutputSchema,
      title: "List a PaperBoy email's attachments",
      _meta: { "paperboy/schemaVersion": PAPERBOY_MCP_SCHEMA_VERSION },
    },
    async ({ messageId }: { messageId: string }) => {
      try {
        const principal = await input.authorize();
        if (!principal) return unauthorizedResult();
        const attachments = await input.services.listAttachments(
          principal,
          messageId,
        );
        const origin = publicOrigin();
        return successResult({
          ...metadata(),
          attachments: await Promise.all(
            attachments.map((attachment) =>
              attachmentOutput(principal, messageId, attachment, origin),
            ),
          ),
        });
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  input.server.registerTool(
    PAPERBOY_EMAIL_MCP_TOOL_NAMES[4],
    {
      annotations: {
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
        readOnlyHint: true,
      },
      description: PAPERBOY_EMAIL_MCP_TOOL_DEFINITIONS[4].description,
      inputSchema: z
        .object({ attachmentId: z.string().uuid(), messageId: z.string().uuid() })
        .strict(),
      outputSchema: attachmentOutputSchema,
      title: "Get a PaperBoy email attachment",
      _meta: { "paperboy/schemaVersion": PAPERBOY_MCP_SCHEMA_VERSION },
    },
    async ({
      attachmentId,
      messageId,
    }: {
      attachmentId: string;
      messageId: string;
    }) => {
      try {
        const principal = await input.authorize();
        if (!principal) return unauthorizedResult();
        const attachment = await input.services.getAttachment(
          principal,
          messageId,
          attachmentId,
        );
        return successResult({
          ...metadata(),
          attachment: await attachmentOutput(principal, messageId, attachment),
        });
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  const metricsInputSchema = z
    .object({
      broadcastId: z.string().max(4000).optional(),
      dimensions: z.string().max(200).optional(),
      domainId: z.string().max(4000).optional(),
      emailId: z.string().max(4000).optional(),
      endDate: z.string().max(64).optional(),
      granularity: z
        .enum(["hourly", "daily", "weekly", "monthly"])
        .optional(),
      metrics: z.string().max(200).optional(),
      startDate: z.string().max(64).optional(),
      timezone: z.string().max(100).optional(),
    })
    .strict();

  input.server.registerTool(
    PAPERBOY_EMAIL_MCP_TOOL_NAMES[5],
    {
      annotations: {
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
        readOnlyHint: true,
      },
      description: PAPERBOY_EMAIL_MCP_TOOL_DEFINITIONS[5].description,
      inputSchema: metricsInputSchema,
      outputSchema: metricsOutputSchema,
      title: "Get PaperBoy email metrics",
      _meta: { "paperboy/schemaVersion": PAPERBOY_MCP_SCHEMA_VERSION },
    },
    async (args: z.infer<typeof metricsInputSchema>) => {
      try {
        const principal = await input.authorize();
        if (!principal) return unauthorizedResult();
        const keyMap: Record<string, string> = {
          broadcastId: "broadcast_id",
          dimensions: "dimensions",
          domainId: "domain_id",
          emailId: "email_id",
          endDate: "end_date",
          granularity: "granularity",
          metrics: "metrics",
          startDate: "start_date",
          timezone: "timezone",
        };
        const query: Record<string, string> = {};
        for (const [key, value] of Object.entries(args)) {
          const mappedKey = Object.hasOwn(keyMap, key)
            ? keyMap[key]
            : undefined;
          if (mappedKey && typeof value === "string") {
            query[mappedKey] = value;
          }
        }
        const result = await input.services.metrics(principal, query);
        return successResult({
          ...metadata(),
          data: result.data,
          endDate: protocolTimestamp(result.endDate),
          granularity: result.granularity,
          startDate: protocolTimestamp(result.startDate),
          timezone: result.timezone,
          totals: result.totals,
        });
      } catch (error) {
        return errorResult(error);
      }
    },
  );
}

function publicOrigin(): string {
  const raw =
    process.env.PAPERBOY_PUBLIC_URL !== undefined
      ? process.env.PAPERBOY_PUBLIC_URL
      : process.env.BETTER_AUTH_URL;
  if (raw === undefined) {
    if (process.env.NODE_ENV === "production") {
      throw new ShareConfigurationError();
    }
    return "http://localhost";
  }
  if (!raw || raw.trim() !== raw || /[\u0000-\u001f\u007f]/.test(raw)) {
    throw new ShareConfigurationError();
  }
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new ShareConfigurationError();
  }
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(
    parsed.hostname.toLowerCase(),
  );
  const insecureLoopback =
    parsed.protocol === "http:" &&
    loopback &&
    process.env.NODE_ENV !== "production";
  if (
    !(parsed.protocol === "https:" || insecureLoopback) ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash
  ) {
    throw new ShareConfigurationError();
  }
  return parsed.origin;
}
