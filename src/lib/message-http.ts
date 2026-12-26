import type { ApiKeyPrincipal } from "@/lib/api-key-auth";
import { AuthorizationError, requireKeyScope } from "@/lib/authorization";
import {
  MAX_CONTROL_JSON_BYTES,
  readBoundedJsonOrResponse,
} from "@/lib/request-json";
import {
  EmailError,
  MESSAGE_STATUSES,
  type MessageStatus,
} from "@/lib/email-core";
import {
  EmailMetricsError,
  type EmailMetricsResult,
} from "@/lib/email-metrics";
import type { MessageEventRecord } from "@/lib/message-event-core";
import type { MessageDetailRecord } from "@/lib/message-events";
import type { MessageDeliveryOverviewRecord } from "@/lib/message-status-core";
import { MessageStatusError } from "@/lib/message-status-core";
import { describeEmailFailure } from "@/lib/email-http";
import { MessageLifecycleError } from "@/lib/message-lifecycle";
import {
  ShareConfigurationError,
  type SharedEmailRecord,
} from "@/lib/message-sharing";
import type { MessageAttachmentRecord } from "@/lib/message-sharing";

export type MessageHttpServices = {
  cancel: (
    principal: ApiKeyPrincipal,
    messageId: string,
  ) => Promise<MessageDetailRecord>;
  get: (
    principal: ApiKeyPrincipal,
    messageId: string,
  ) => Promise<MessageDetailRecord>;
  list: (
    principal: ApiKeyPrincipal,
    query: { limit?: unknown; page?: unknown; status?: MessageStatus },
  ) => Promise<{
    limit: number;
    messages: MessageDeliveryOverviewRecord[];
    page: number;
    total: number;
  }>;
  listEvents: (
    principal: ApiKeyPrincipal,
    messageId: string,
  ) => Promise<MessageEventRecord[]>;
  listAttachments: (
    principal: ApiKeyPrincipal,
    messageId: string,
  ) => Promise<MessageAttachmentRecord[]>;
  getAttachment: (
    principal: ApiKeyPrincipal,
    messageId: string,
    attachmentId: string,
  ) => Promise<MessageAttachmentRecord>;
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
  share: (
    principal: ApiKeyPrincipal,
    messageId: string,
    input: { expiresIn?: unknown; origin: string },
  ) => Promise<{ expiresAt: Date; id: string; url: string }>;
  metrics: (
    principal: ApiKeyPrincipal,
    query: Record<string, string>,
  ) => Promise<EmailMetricsResult & { data: { data: { metric: string; value: number }[]; dimensions: Record<string, string | null> }[] }>;
  reschedule: (
    principal: ApiKeyPrincipal,
    messageId: string,
    payload: unknown,
  ) => Promise<MessageDetailRecord>;
  retry: (
    principal: ApiKeyPrincipal,
    messageId: string,
  ) => Promise<MessageDetailRecord>;
};

type MessageHttpDependencies = {
  authenticate: (request: Request) => Promise<ApiKeyPrincipal | null>;
  services: MessageHttpServices;
};

function json(body: unknown, status: number, headers?: HeadersInit): Response {
  return Response.json(body, {
    headers: {
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      ...headers,
    },
    status,
  });
}

function unauthorized(): Response {
  return json(
    {
      error: {
        code: "unauthorized",
        message: "A valid PaperBoy API key is required.",
      },
    },
    401,
    { "WWW-Authenticate": 'Bearer realm="PaperBoy"' },
  );
}

function failure(error: unknown): Response {
  if (error instanceof AuthorizationError) {
    return json(
      {
        error: {
          code: "forbidden",
          message:
            "The API key creator's current role does not allow message access.",
        },
      },
      403,
    );
  }

  if (error instanceof MessageStatusError) {
    if (error.code === "MESSAGE_NOT_FOUND") {
      return json(
        {
          error: {
            code: "email_not_found",
            message: "No email with that ID exists in this environment.",
          },
        },
        404,
      );
    }

    return json(
      {
        error: {
          code: "membership_required",
          message: "Create a new API key from a current organization member.",
        },
      },
      403,
    );
  }

  if (error instanceof EmailError) {
    return json(
      {
        error: {
          code: "validation_error",
          fields: error.issues,
          message: "Correct the invalid email fields and try again.",
        },
      },
      422,
    );
  }

  if (error instanceof EmailMetricsError) {
    if (error.code === "MEMBERSHIP_REQUIRED") {
      return json(
        {
          error: {
            code: "membership_required",
            message: "Create a new API key from a current organization member.",
          },
        },
        403,
      );
    }

    return json(
      {
        error: {
          code: "validation_error",
          fields: error.issues,
          message: "Correct the invalid metrics fields and try again.",
        },
      },
      422,
    );
  }

  if (error instanceof ShareConfigurationError) {
    return json(
      {
        error: {
          code: "share_unavailable",
          message:
            "The operator must configure PAPERBOY_SHARE_SIGNING_KEY to enable share links.",
        },
      },
      503,
    );
  }

  if (error instanceof MessageLifecycleError) {
    if (error.code === "MESSAGE_NOT_FOUND") {
      return json(
        {
          error: {
            code: "email_not_found",
            message: "No email with that ID exists in this environment.",
          },
        },
        404,
      );
    }

    if (error.code === "MEMBERSHIP_REQUIRED") {
      return json(
        {
          error: {
            code: "membership_required",
            message: "Create a new API key from a current organization member.",
          },
        },
        403,
      );
    }

    if (error.code === "NOT_CANCELLABLE") {
      return json(
        {
          error: {
            code: "email_not_cancellable",
            message:
              "Only a queued email can be cancelled. Sent, failed, and cancelled emails are final.",
          },
        },
        422,
      );
    }

    if (error.code === "NOT_RETRYABLE") {
      return json(
        {
          error: {
            code: "email_not_retryable",
            message: "Only an email that failed can be sent again.",
          },
        },
        422,
      );
    }

    if (error.code === "NOT_RESCHEDULABLE") {
      return json(
        {
          error: {
            code: "email_not_reschedulable",
            message: "Only a queued email can be rescheduled.",
          },
        },
        422,
      );
    }

    return json(
      {
        error: {
          code: "validation_error",
          fields: error.issues,
          message: "Correct the scheduled email fields and try again.",
        },
      },
      422,
    );
  }

  console.error("PaperBoy message read operation failed.");
  return json(
    {
      error: {
        code: "internal_error",
        message: "The message operation failed.",
      },
    },
    500,
  );
}

export function serializeMessageEvent(event: MessageEventRecord) {
  return {
    created_at: event.createdAt.toISOString(),
    data: event.data,
    id: event.id,
    message_id: event.messageId,
    type: event.type,
  };
}

/**
 * Project an already-authorized detail record into the public snake_case email
 * response, using UTC ISO timestamps and null for absent dates. Preserve tags,
 * recipients (including BCC), and attachment metadata/CIDs, but omit bytes.
 * This formatter performs no authorization or content redaction itself.
 */
export function serializeMessage(message: MessageDetailRecord) {
  const timestamp = (value: Date | null) => value?.toISOString() ?? null;

  return {
    attachments: message.attachments.map((attachment) => ({
      content_id: attachment.contentId,
      content_type: attachment.contentType,
      filename: attachment.filename,
      id: attachment.id,
      size: attachment.size,
    })),
    attempt_count: message.attemptCount,
    bcc: message.bcc,
    cancelled_at: timestamp(message.cancelledAt),
    cc: message.cc,
    created_at: message.createdAt.toISOString(),
    delivery_mode: message.deliveryMode,
    domain_id: message.domainId,
    environment: message.environment,
    failed_at: timestamp(message.failedAt),
    failure_reason: message.failureReason,
    from: message.from,
    headers: message.headers,
    html: message.html,
    id: message.id,
    last_attempt_at: timestamp(message.lastAttemptAt),
    last_error_code: message.lastErrorCode,
    next_attempt_at: timestamp(message.nextAttemptAt),
    object: "email" as const,
    open_tracking_enabled: message.openTrackingEnabled,
    click_tracking_enabled: message.clickTrackingEnabled,
    provider: message.provider,
    provider_message_id: message.providerMessageId,
    scheduled_at: timestamp(message.scheduledAt),
    sent_at: timestamp(message.sentAt),
    status: message.status,
    subject: message.subject,
    tags: message.tags,
    text: message.text,
    to: message.to,
    updated_at: message.updatedAt.toISOString(),
  };
}

export function serializeMessageSummary(
  message: MessageDeliveryOverviewRecord,
) {
  const timestamp = (value: Date | null) => value?.toISOString() ?? null;

  return {
    cancelled_at: timestamp(message.cancelledAt),
    created_at: message.createdAt.toISOString(),
    domain_id: message.domainId,
    environment: message.environment,
    from: message.from,
    id: message.id,
    object: "email" as const,
    provider: message.provider,
    provider_message_id: message.providerMessageId,
    scheduled_at: timestamp(message.scheduledAt),
    sent_at: timestamp(message.sentAt),
    status: message.status,
    subject: message.subject,
    to: message.to,
    updated_at: message.updatedAt.toISOString(),
  };
}

async function principal(
  request: Request,
  dependencies: MessageHttpDependencies,
): Promise<ApiKeyPrincipal | Response> {
  return (await dependencies.authenticate(request)) ?? unauthorized();
}

export async function handleGetMessageRequest(
  request: Request,
  messageId: string,
  dependencies: MessageHttpDependencies,
): Promise<Response> {
  const authenticated = await principal(request, dependencies);

  if (authenticated instanceof Response) {
    return authenticated;
  }

  try {
    requireKeyScope(authenticated.scopes, "messages.read");
    return json(
      serializeMessage(await dependencies.services.get(authenticated, messageId)),
      200,
    );
  } catch (error) {
    return failure(error);
  }
}

export async function handleListMessagesRequest(
  request: Request,
  dependencies: MessageHttpDependencies,
): Promise<Response> {
  const authenticated = await principal(request, dependencies);

  if (authenticated instanceof Response) {
    return authenticated;
  }

  try {
    requireKeyScope(authenticated.scopes, "messages.read");
    const query = new URL(request.url).searchParams;
    const asked = query.get("status");
    const status = MESSAGE_STATUSES.find((value) => value === asked);
    if (asked !== null && !status) {
      return json(
        {
          error: {
            code: "validation_error",
            fields: [
              { field: "status", message: `Must be one of ${MESSAGE_STATUSES.join(", ")}.` },
            ],
            message: "Correct the status and try again.",
          },
        },
        422,
      );
    }
    const result = await dependencies.services.list(authenticated, {
      limit: query.get("limit"),
      page: query.get("page"),
      ...(status ? { status } : {}),
    });
    return json(
      {
        data: result.messages.map(serializeMessageSummary),
        limit: result.limit,
        page: result.page,
        total: result.total,
      },
      200,
    );
  } catch (error) {
    return failure(error);
  }
}

async function readJsonBody(request: Request): Promise<unknown | Response> {
  const parsed = await readBoundedJsonOrResponse(request, {
    maxBytes: MAX_CONTROL_JSON_BYTES,
  });
  return parsed.ok ? parsed.value : parsed.response;
}

export async function handleRescheduleMessageRequest(
  request: Request,
  messageId: string,
  dependencies: MessageHttpDependencies,
): Promise<Response> {
  const authenticated = await principal(request, dependencies);

  if (authenticated instanceof Response) {
    await request.body?.cancel().catch(() => undefined);
    return authenticated;
  }

  try {
    requireKeyScope(authenticated.scopes, "messages.send");
  } catch (error) {
    await request.body?.cancel().catch(() => undefined);
    return failure(error);
  }

  const payload = await readJsonBody(request);
  if (payload instanceof Response) return payload;

  try {
    return json(
      serializeMessage(
        await dependencies.services.reschedule(
          authenticated,
          messageId,
          payload,
        ),
      ),
      200,
    );
  } catch (error) {
    return failure(error);
  }
}

export async function handleCancelMessageRequest(
  request: Request,
  messageId: string,
  dependencies: MessageHttpDependencies,
): Promise<Response> {
  const authenticated = await principal(request, dependencies);

  if (authenticated instanceof Response) {
    return authenticated;
  }

  try {
    requireKeyScope(authenticated.scopes, "messages.send");
    return json(
      serializeMessage(
        await dependencies.services.cancel(authenticated, messageId),
      ),
      200,
    );
  } catch (error) {
    return failure(error);
  }
}

export async function handleRetryMessageRequest(
  request: Request,
  messageId: string,
  dependencies: MessageHttpDependencies,
): Promise<Response> {
  const authenticated = await principal(request, dependencies);

  if (authenticated instanceof Response) {
    return authenticated;
  }

  try {
    requireKeyScope(authenticated.scopes, "messages.send");
    return json(
      serializeMessage(await dependencies.services.retry(authenticated, messageId)),
      200,
    );
  } catch (error) {
    if (error instanceof MessageLifecycleError || error instanceof AuthorizationError) {
      return failure(error);
    }
    // A retry can be refused for every reason that a new send can.
    const refused = describeEmailFailure(error);
    return json(refused.body, refused.status, refused.headers);
  }
}

export async function handleListMessageEventsRequest(
  request: Request,
  messageId: string,
  dependencies: MessageHttpDependencies,
): Promise<Response> {
  const authenticated = await principal(request, dependencies);

  if (authenticated instanceof Response) {
    return authenticated;
  }

  try {
    requireKeyScope(authenticated.scopes, "messages.read");
    const events = await dependencies.services.listEvents(
      authenticated,
      messageId,
    );
    return json({ data: events.map(serializeMessageEvent) }, 200);
  } catch (error) {
    return failure(error);
  }
}

function serializeAttachment(
  attachment: MessageAttachmentRecord,
  downloadUrl: string,
) {
  return {
    content_id: attachment.contentId,
    content_type: attachment.contentType,
    download_url: downloadUrl,
    filename: attachment.filename,
    id: attachment.id,
  };
}

export async function handleShareEmailRequest(
  request: Request,
  messageId: string,
  dependencies: MessageHttpDependencies,
): Promise<Response> {
  const authenticated = await principal(request, dependencies);

  if (authenticated instanceof Response) {
    await request.body?.cancel().catch(() => undefined);
    return authenticated;
  }

  try {
    requireKeyScope(authenticated.scopes, "emails.share");
  } catch (error) {
    await request.body?.cancel().catch(() => undefined);
    return failure(error);
  }

  const parsed = await readBoundedJsonOrResponse(request, {
    allowEmpty: true,
    invalidMessage: "Request body must be valid JSON.",
    maxBytes: MAX_CONTROL_JSON_BYTES,
  });
  if (!parsed.ok) return parsed.response;
  const payload = parsed.value;

  try {
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      throw new EmailError("VALIDATION_ERROR", [
        { field: "body", message: "Must be a JSON object." },
      ]);
    }
    const prototype = Object.getPrototypeOf(payload);
    if (prototype !== Object.prototype && prototype !== null) {
      throw new EmailError("VALIDATION_ERROR", [
        { field: "body", message: "Must be a JSON object." },
      ]);
    }
    const input = payload as Record<string, unknown>;
    const unsupported = Object.keys(input).filter(
      (field) => field !== "expires_in",
    );
    if (unsupported.length > 0) {
      throw new EmailError(
        "VALIDATION_ERROR",
        unsupported.slice(0, 100).map((field) => ({
          field,
          message: "This field is not supported.",
        })),
      );
    }
    const origin = new URL(request.url).origin;
    const expiresIn = Object.hasOwn(input, "expires_in")
      ? input["expires_in"]
      : undefined;
    const shared = await dependencies.services.share(authenticated, messageId, {
      expiresIn,
      origin,
    });
    return json(
      {
        expires_at: shared.expiresAt.toISOString(),
        id: shared.id,
        url: shared.url,
      },
      200,
    );
  } catch (error) {
    return failure(error);
  }
}

export async function handleListMessageAttachmentsRequest(
  request: Request,
  messageId: string,
  dependencies: MessageHttpDependencies,
): Promise<Response> {
  const authenticated = await principal(request, dependencies);

  if (authenticated instanceof Response) {
    return authenticated;
  }

  try {
    requireKeyScope(authenticated.scopes, "messages.read");
    const origin = new URL(request.url).origin;
    const attachments = await dependencies.services.listAttachments(
      authenticated,
      messageId,
    );
    const data = await Promise.all(
      attachments.map(async (attachment) => {
        const download = dependencies.services.signAttachmentDownloadUrl
          ? dependencies.services.signAttachmentDownloadUrl(
              attachment.messageId,
              attachment.id,
              origin,
            )
          : await dependencies.services.attachmentDownloadUrl(
              authenticated,
              messageId,
              attachment.id,
              origin,
            );
        return serializeAttachment(attachment, download.url);
      }),
    );
    return json({ data, object: "list" }, 200);
  } catch (error) {
    return failure(error);
  }
}

export async function handleGetMessageAttachmentRequest(
  request: Request,
  messageId: string,
  attachmentId: string,
  dependencies: MessageHttpDependencies,
): Promise<Response> {
  const authenticated = await principal(request, dependencies);

  if (authenticated instanceof Response) {
    return authenticated;
  }

  try {
    requireKeyScope(authenticated.scopes, "messages.read");
    const origin = new URL(request.url).origin;
    const attachment = await dependencies.services.getAttachment(
      authenticated,
      messageId,
      attachmentId,
    );
    const download = dependencies.services.signAttachmentDownloadUrl
      ? dependencies.services.signAttachmentDownloadUrl(
          attachment.messageId,
          attachment.id,
          origin,
        )
      : await dependencies.services.attachmentDownloadUrl(
          authenticated,
          messageId,
          attachmentId,
          origin,
        );
    return json(serializeAttachment(attachment, download.url), 200);
  } catch (error) {
    return failure(error);
  }
}

const METRICS_LIST_PARAMS = new Set([
  "broadcast_id",
  "dimensions",
  "domain_id",
  "email_id",
  "metrics",
]);

function metricsQueryParams(url: string): Record<string, string> {
  const searchParams = new URL(url).searchParams;
  const query: Record<string, string> = {};
  for (const key of new Set(searchParams.keys())) {
    if (key === "__proto__" || key === "constructor" || key === "prototype") {
      continue;
    }
    if (METRICS_LIST_PARAMS.has(key)) {
      const rawValues = searchParams.getAll(key);
      if (rawValues.some((entry) => /[\u0000-\u001f\u007f]/.test(entry))) {
        query[key] = rawValues.join(",");
      } else {
        const values = rawValues.filter((entry) => entry.length > 0);
        query[key] = values.join(",");
      }
    } else {
      const value = searchParams.get(key);
      if (value !== null) {
        query[key] = value;
      }
    }
  }
  return query;
}

export async function handleGetEmailMetricsRequest(
  request: Request,
  dependencies: MessageHttpDependencies,
): Promise<Response> {
  const authenticated = await principal(request, dependencies);

  if (authenticated instanceof Response) {
    return authenticated;
  }

  try {
    requireKeyScope(authenticated.scopes, "emails.metrics");
    const query = metricsQueryParams(request.url);
    const result = await dependencies.services.metrics(authenticated, query);
    return json(
      {
        data: result.data,
        end_date: result.endDate.toISOString(),
        granularity: result.granularity,
        start_date: result.startDate.toISOString(),
        timezone: result.timezone,
        totals: result.totals,
      },
      200,
    );
  } catch (error) {
    return failure(error);
  }
}

const SHARED_EMAIL_HEADERS = {
  "Referrer-Policy": "no-referrer",
} as const;

export async function handleGetSharedEmailRequest(
  token: string,
  lookup: (token: string) => Promise<SharedEmailRecord>,
): Promise<Response> {
  try {
    const shared = await lookup(token);
    return json(
      {
        expires_at: shared.expiresAt.toISOString(),
        from: shared.from,
        html: shared.html,
        id: shared.id,
        subject: shared.subject,
        text: shared.text,
        to: shared.to,
      },
      200,
      SHARED_EMAIL_HEADERS,
    );
  } catch (error) {
    if (error instanceof ShareConfigurationError) {
      return json(
        {
          error: {
            code: "share_unavailable",
            message:
              "The operator must configure PAPERBOY_SHARE_SIGNING_KEY to enable share links.",
          },
        },
        503,
        SHARED_EMAIL_HEADERS,
      );
    }

    if (error instanceof MessageStatusError) {
      return json(
        {
          error: {
            code: "not_found",
            message: "This share link is invalid or expired.",
          },
        },
        404,
        SHARED_EMAIL_HEADERS,
      );
    }

    console.error("PaperBoy shared email read failed.");
    return json(
      {
        error: {
          code: "internal_error",
          message: "The shared email could not be loaded.",
        },
      },
      500,
      SHARED_EMAIL_HEADERS,
    );
  }
}
