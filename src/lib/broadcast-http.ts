import type { ApiKeyPrincipal } from "@/lib/api-key-auth";
import { AudienceError } from "@/lib/audience-core";
import { AuthorizationError, requireKeyScope } from "@/lib/authorization";
import {
  MAX_BROADCAST_JSON_BYTES,
  MAX_CONTROL_JSON_BYTES,
  readBoundedJsonOrResponse,
} from "@/lib/request-json";
import {
  BroadcastError,
  type BroadcastValidationIssue,
} from "@/lib/broadcast-core";
import type {
  BroadcastClickedLink,
  BroadcastRecord,
  BroadcastSummary,
  BroadcastRecipientView,
} from "@/lib/broadcasts";
import { TemplateError } from "@/lib/template-core";
import { EmailError, normalizeIdempotencyKey } from "@/lib/email-core";
import { UnsubscribeConfigurationError } from "@/lib/unsubscribe-core";

export type BroadcastHttpServices = {
  cancel: (
    principal: ApiKeyPrincipal,
    broadcastId: string,
  ) => Promise<BroadcastRecord>;
  create: (
    principal: ApiKeyPrincipal,
    payload: unknown,
    idempotencyKey?: string | null,
  ) => Promise<BroadcastRecord>;
  delete: (
    principal: ApiKeyPrincipal,
    broadcastId: string,
  ) => Promise<void>;
  get: (
    principal: ApiKeyPrincipal,
    broadcastId: string,
  ) => Promise<BroadcastRecord>;
  list: (principal: ApiKeyPrincipal) => Promise<BroadcastSummary[]>;
  listClickedLinks: (
    principal: ApiKeyPrincipal,
    broadcastId: string,
  ) => Promise<BroadcastClickedLink[]>;
  listRecipients: (
    principal: ApiKeyPrincipal,
    broadcastId: string,
    filter: {
      after?: number;
      bounceType?: string;
      email?: string;
      limit?: number;
      type?: string;
    },
  ) => Promise<BroadcastRecipientView[]>;
  send: (
    principal: ApiKeyPrincipal,
    broadcastId: string,
    payload: unknown,
  ) => Promise<BroadcastRecord>;
  pause: (
    principal: ApiKeyPrincipal,
    broadcastId: string,
  ) => Promise<BroadcastRecord>;
  resume: (
    principal: ApiKeyPrincipal,
    broadcastId: string,
  ) => Promise<BroadcastRecord>;
  update: (
    principal: ApiKeyPrincipal,
    broadcastId: string,
    payload: unknown,
  ) => Promise<BroadcastRecord>;
};

type BroadcastHttpDependencies = {
  authenticate: (request: Request) => Promise<ApiKeyPrincipal | null>;
  services: BroadcastHttpServices;
};

function json(body: unknown, status: number): Response {
  return Response.json(body, {
    headers: {
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    },
    status,
  });
}

function unauthorized(): Response {
  return Response.json(
    {
      error: {
        code: "unauthorized",
        message: "A valid PaperBoy API key is required.",
      },
    },
    {
      headers: {
        "Cache-Control": "no-store",
        "WWW-Authenticate": 'Bearer realm="PaperBoy"',
        "X-Content-Type-Options": "nosniff",
      },
      status: 401,
    },
  );
}

function failure(error: unknown): Response {
  let code = "internal_error";
  let fields: BroadcastValidationIssue[] | undefined;
  let message = "The broadcast operation failed.";
  let status = 500;

  if (error instanceof AuthorizationError) {
    code = "forbidden";
    message = "The API key creator's current role does not allow this broadcast operation.";
    status = 403;
  } else if (error instanceof BroadcastError) {
    if (error.code === "MEMBERSHIP_REQUIRED") {
      code = "forbidden";
      message = "Create a new API key from a current organization owner or admin.";
      status = 403;
    } else if (error.code === "BROADCAST_NOT_FOUND") {
      code = "broadcast_not_found";
      message = "No broadcast with that ID exists in this organization.";
      status = 404;
    } else if (error.code === "IDEMPOTENCY_CONFLICT") {
      code = "idempotency_conflict";
      message = "This Idempotency-Key was already used for a different broadcast.";
      status = 409;
    } else if (error.code === "INVALID_TRANSITION") {
      code = "invalid_broadcast_transition";
      message = "This broadcast cannot make that state transition.";
      status = 409;
    } else {
      code = "validation_error";
      fields = error.issues;
      message = "Correct the invalid broadcast fields and try again.";
      status = 422;
    }
  } else if (error instanceof EmailError) {
    code = "validation_error";
    fields = error.issues;
    message = "Correct the Idempotency-Key and try again.";
    status = 422;
  } else if (error instanceof TemplateError) {
    if (error.code === "TEMPLATE_NOT_FOUND") {
      code = "template_not_found";
      message = "No template with that ID exists in this organization.";
      status = 404;
    } else if (error.code === "TEMPLATE_NOT_PUBLISHED") {
      code = "template_not_published";
      message = "Publish the template before broadcasting with it.";
      status = 422;
    } else if (error.code === "MEMBERSHIP_REQUIRED") {
      code = "forbidden";
      message = "Create a new API key from a current organization owner or admin.";
      status = 403;
    } else {
      code = "validation_error";
      fields = error.issues;
      message = "Correct the invalid template fields and try again.";
      status = 422;
    }
  } else if (error instanceof AudienceError) {
    if (error.code === "MEMBERSHIP_REQUIRED") {
      code = "forbidden";
      message = "Create a new API key from a current organization owner or admin.";
      status = 403;
    } else if (error.code === "AUDIENCE_NOT_FOUND") {
      code = "audience_not_found";
      message = "No audience with that ID exists in this organization.";
      status = 404;
    } else if (error.code === "AUDIENCE_EMPTY") {
      code = "audience_empty";
      message = "The audience has no active subscribed contacts.";
      status = 409;
    } else {
      code = "validation_error";
      fields = error.issues;
      message = "Correct the invalid audience fields and try again.";
      status = 422;
    }
  } else if (error instanceof UnsubscribeConfigurationError) {
    code = "unsubscribe_unavailable";
    message = "The operator must configure PaperBoy unsubscribe signing before sending broadcasts.";
    status = 503;
  } else {
    console.error("PaperBoy broadcast operation failed.");
  }

  return json(
    {
      error: {
        code,
        ...(fields ? { fields } : {}),
        message,
      },
    },
    status,
  );
}

export function serializeBroadcast(record: BroadcastSummary) {
  return {
    cancelled_at: record.cancelledAt?.toISOString() ?? null,
    completed_at: record.completedAt?.toISOString() ?? null,
    created_at: record.createdAt.toISOString(),
    environment: record.environment,
    from: record.from,
    id: record.id,
    name: record.name,
    hold_reason: record.holdReason ?? null,
    paused_at: record.pausedAt?.toISOString() ?? null,
    progress: record.progress,
    scheduled_at: record.scheduledFor?.toISOString() ?? null,
    source_audience_id: record.sourceAudienceId,
    source_template_id: record.sourceTemplateId,
    status: record.status,
    template_name: record.templateName,
    subject: record.templateSubject,
    updated_at: record.updatedAt.toISOString(),
  };
}

async function authenticate(
  request: Request,
  dependencies: BroadcastHttpDependencies,
): Promise<ApiKeyPrincipal | Response> {
  return (await dependencies.authenticate(request)) ?? unauthorized();
}

export async function handleCreateBroadcastRequest(
  request: Request,
  dependencies: BroadcastHttpDependencies,
): Promise<Response> {
  const principal = await authenticate(request, dependencies);

  if (principal instanceof Response) {
    await request.body?.cancel().catch(() => undefined);
    return principal;
  }

  try {
    requireKeyScope(principal.scopes, "broadcasts.create");
  } catch (error) {
    await request.body?.cancel().catch(() => undefined);
    return failure(error);
  }

  const parsed = await readBoundedJsonOrResponse(request, {
    invalidMessage: "Request body must be valid JSON.",
    maxBytes: MAX_BROADCAST_JSON_BYTES,
  });
  if (!parsed.ok) return parsed.response;
  const payload = parsed.value;

  try {
    const idempotencyKey = normalizeIdempotencyKey(request.headers.get("Idempotency-Key"));
    const broadcast = await dependencies.services.create(principal, payload, idempotencyKey);
    return json({ data: serializeBroadcast(broadcast) }, 201);
  } catch (error) {
    return failure(error);
  }
}

export async function handleListBroadcastsRequest(
  request: Request,
  dependencies: BroadcastHttpDependencies,
): Promise<Response> {
  const principal = await authenticate(request, dependencies);

  if (principal instanceof Response) {
    return principal;
  }

  try {
    requireKeyScope(principal.scopes, "broadcasts.read");
    const records = await dependencies.services.list(principal);
    return json({ data: records.map(serializeBroadcast) }, 200);
  } catch (error) {
    return failure(error);
  }
}

export async function handleGetBroadcastRequest(
  request: Request,
  broadcastId: string,
  dependencies: BroadcastHttpDependencies,
): Promise<Response> {
  const principal = await authenticate(request, dependencies);

  if (principal instanceof Response) {
    return principal;
  }

  try {
    requireKeyScope(principal.scopes, "broadcasts.read");
    const record = await dependencies.services.get(principal, broadcastId);
    return json({ data: serializeBroadcast(record) }, 200);
  } catch (error) {
    return failure(error);
  }
}

export async function handleUpdateBroadcastRequest(
  request: Request,
  broadcastId: string,
  dependencies: BroadcastHttpDependencies,
): Promise<Response> {
  const principal = await authenticate(request, dependencies);
  if (principal instanceof Response) {
    await request.body?.cancel().catch(() => undefined);
    return principal;
  }

  try {
    requireKeyScope(principal.scopes, "broadcasts.control");
  } catch (error) {
    await request.body?.cancel().catch(() => undefined);
    return failure(error);
  }

  const parsed = await readBoundedJsonOrResponse(request, {
    invalidMessage: "Request body must be valid JSON.",
    maxBytes: MAX_BROADCAST_JSON_BYTES,
  });
  if (!parsed.ok) return parsed.response;
  const payload = parsed.value;

  try {
    const record = await dependencies.services.update(
      principal,
      broadcastId,
      payload,
    );
    return json({ data: serializeBroadcast(record) }, 200);
  } catch (error) {
    return failure(error);
  }
}

async function handleControlBroadcastRequest(
  request: Request,
  broadcastId: string,
  operation: "cancel" | "pause" | "resume",
  dependencies: BroadcastHttpDependencies,
): Promise<Response> {
  const principal = await authenticate(request, dependencies);

  if (principal instanceof Response) {
    return principal;
  }

  try {
    requireKeyScope(principal.scopes, "broadcasts.control");
    const record = await dependencies.services[operation](
      principal,
      broadcastId,
    );
    return json({ data: serializeBroadcast(record) }, 200);
  } catch (error) {
    return failure(error);
  }
}

export function serializeBroadcastRecipient(view: BroadcastRecipientView) {
  return {
    bounced_at: view.bouncedAt?.toISOString() ?? null,
    clicked_at: view.clickedAt?.toISOString() ?? null,
    complained_at: view.complainedAt?.toISOString() ?? null,
    contact_id: view.contactId,
    delivered_at: view.deliveredAt?.toISOString() ?? null,
    email: view.email,
    message_id: view.messageId,
    opened_at: view.openedAt?.toISOString() ?? null,
    position: view.position,
    sent_at: view.sentAt?.toISOString() ?? null,
    status: view.status,
    unsubscribed: view.unsubscribed,
  };
}

export function serializeBroadcastClickedLink(link: BroadcastClickedLink) {
  return {
    click_count: link.clickCount,
    unique_clicks: link.uniqueClicks,
    url: link.url,
  };
}

export function handlePauseBroadcastRequest(
  request: Request,
  broadcastId: string,
  dependencies: BroadcastHttpDependencies,
) {
  return handleControlBroadcastRequest(request, broadcastId, "pause", dependencies);
}

export function handleResumeBroadcastRequest(
  request: Request,
  broadcastId: string,
  dependencies: BroadcastHttpDependencies,
) {
  return handleControlBroadcastRequest(request, broadcastId, "resume", dependencies);
}

export function handleCancelBroadcastRequest(
  request: Request,
  broadcastId: string,
  dependencies: BroadcastHttpDependencies,
) {
  return handleControlBroadcastRequest(request, broadcastId, "cancel", dependencies);
}

export async function handleDeleteBroadcastRequest(
  request: Request,
  broadcastId: string,
  dependencies: BroadcastHttpDependencies,
): Promise<Response> {
  const principal = await authenticate(request, dependencies);

  if (principal instanceof Response) {
    return principal;
  }

  try {
    requireKeyScope(principal.scopes, "broadcasts.delete");
    await dependencies.services.delete(principal, broadcastId);
    return json({ data: { deleted: true, id: broadcastId } }, 200);
  } catch (error) {
    return failure(error);
  }
}

export async function handleSendBroadcastRequest(
  request: Request,
  broadcastId: string,
  dependencies: BroadcastHttpDependencies,
): Promise<Response> {
  const principal = await authenticate(request, dependencies);

  if (principal instanceof Response) {
    await request.body?.cancel().catch(() => undefined);
    return principal;
  }

  try {
    requireKeyScope(principal.scopes, "broadcasts.control");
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
    const record = await dependencies.services.send(
      principal,
      broadcastId,
      payload,
    );
    return json({ data: serializeBroadcast(record) }, 200);
  } catch (error) {
    return failure(error);
  }
}

export async function handleListBroadcastRecipientsRequest(
  request: Request,
  broadcastId: string,
  dependencies: BroadcastHttpDependencies,
): Promise<Response> {
  const principal = await authenticate(request, dependencies);

  if (principal instanceof Response) {
    return principal;
  }

  try {
    requireKeyScope(principal.scopes, "broadcasts.read");
    const query = new URL(request.url).searchParams;
    const rawLimit = query.get("limit")?.trim() ?? "";
    const limit = /^\d+$/.test(rawLimit) ? Number(rawLimit) : Number.NaN;
    const recipients = await dependencies.services.listRecipients(
      principal,
      broadcastId,
      {
        // Passed on even when it is not a number, so that a typo is an error and
        // not the first page again.
        ...(query.get("after")
          ? { after: /^\d+$/.test(query.get("after") as string) ? Number(query.get("after")) : Number.NaN }
          : {}),
        ...(query.get("bounce_type") ? { bounceType: query.get("bounce_type") as string } : {}),
        ...(query.get("email") ? { email: query.get("email") as string } : {}),
        ...(Number.isSafeInteger(limit) && limit >= 1
          ? { limit: Math.min(limit, 100) }
          : {}),
        ...(query.get("type") ? { type: query.get("type") as string } : {}),
      },
    );
    return json(
      { data: recipients.map(serializeBroadcastRecipient) },
      200,
    );
  } catch (error) {
    return failure(error);
  }
}

export async function handleListBroadcastClickedLinksRequest(
  request: Request,
  broadcastId: string,
  dependencies: BroadcastHttpDependencies,
): Promise<Response> {
  const principal = await authenticate(request, dependencies);

  if (principal instanceof Response) {
    return principal;
  }

  try {
    requireKeyScope(principal.scopes, "broadcasts.read");
    const links = await dependencies.services.listClickedLinks(
      principal,
      broadcastId,
    );
    return json({ data: links.map(serializeBroadcastClickedLink) }, 200);
  } catch (error) {
    return failure(error);
  }
}
