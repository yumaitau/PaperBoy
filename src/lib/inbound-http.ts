import type { ApiKeyPrincipal } from "@/lib/api-key-auth";
import { isKeyScopeGranted, type OrgPermission } from "@/lib/authorization";
import { DomainError } from "@/lib/domain-core";
import {
  describeEmailFailure,
  emailJson,
} from "@/lib/email-http";
import {
  MAX_EMAIL_JSON_BYTES,
  readBoundedJsonOrResponse,
} from "@/lib/request-json";
import {
  inboundEmailApiBody,
  inboundEmailSummaryApiBody,
  isDiscardedInboundEmail,
  type DiscardedInboundEmail,
} from "@/lib/inbound-core";
import type {
  ReceivedEmailAttachmentRecord,
  ReceivedEmailRecord,
  ReceivedEmailSummary,
} from "@/lib/inbound";
import { MessageStatusError } from "@/lib/message-status-core";
import { ShareConfigurationError } from "@/lib/share-links";

export type InboundHttpDependencies = {
  authenticate: (request: Request) => Promise<ApiKeyPrincipal | null>;
  get?: (
    principal: ApiKeyPrincipal,
    receivedEmailId: string,
  ) => Promise<ReceivedEmailRecord>;
  list?: (
    principal: ApiKeyPrincipal,
    page: { after?: string; limit?: number },
  ) => Promise<ReceivedEmailSummary[]>;
  listAttachments?: (
    principal: ApiKeyPrincipal,
    receivedEmailId: string,
  ) => Promise<ReceivedEmailAttachmentRecord[]>;
  getAttachment?: (
    principal: ApiKeyPrincipal,
    receivedEmailId: string,
    attachmentId: string,
  ) => Promise<ReceivedEmailAttachmentRecord>;
  receive?: (
    principal: ApiKeyPrincipal,
    payload: unknown,
  ) => Promise<ReceivedEmailRecord | DiscardedInboundEmail>;
};

function scopeDenied(principal: ApiKeyPrincipal, permission: OrgPermission): Response | null {
  if (isKeyScopeGranted(principal.scopes, permission)) return null;
  return emailJson(
    {
      error: {
        code: "forbidden",
        message: `This API key is not granted the ${permission} scope required for received email.`,
      },
    },
    403,
  );
}

function unauthorized(): Response {
  return emailJson(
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

function inboundFailure(error: unknown): Response {
  if (error instanceof MessageStatusError) {
    if (error.code === "MESSAGE_NOT_FOUND") {
      return emailJson(
        {
          error: {
            code: "email_not_found",
            message: "No received email with that ID exists in this environment.",
          },
        },
        404,
      );
    }

    return emailJson(
      {
        error: {
          code: "membership_required",
          message: "Create a new API key from a current organization member.",
        },
      },
      403,
    );
  }

  if (error instanceof ShareConfigurationError) {
    return emailJson(
      {
        error: {
          code: "share_unavailable",
          message:
            "The operator must configure PAPERBOY_SHARE_SIGNING_KEY to enable attachment download links.",
        },
      },
      503,
    );
  }

  if (error instanceof DomainError) {
    if (error.code === "MEMBERSHIP_REQUIRED") {
      return emailJson(
        {
          error: {
            code: "membership_required",
            message: "Create a new API key from a current organization member.",
          },
        },
        403,
      );
    }
    const invalid = error.code === "INVALID_DOMAIN";
    return emailJson(
      {
        error: {
          code: invalid ? "invalid_to_domain" : "domain_not_verified",
          message: invalid
            ? "The inbound recipient must use a valid organization domain."
            : "Verify the inbound recipient domain before receiving with a live API key.",
        },
      },
      422,
    );
  }

  const failure = describeEmailFailure(error);
  return emailJson(failure.body, failure.status, failure.headers);
}

export async function handleReceiveInboundEmailRequest(
  request: Request,
  dependencies: InboundHttpDependencies,
): Promise<Response> {
  const principal = await dependencies.authenticate(request);
  if (!principal) {
    await request.body?.cancel().catch(() => undefined);
    return unauthorized();
  }
  const denied = scopeDenied(principal, "feedback.ingest");
  if (denied) {
    await request.body?.cancel().catch(() => undefined);
    return denied;
  }

  const parsed = await readBoundedJsonOrResponse(request, {
    maxBytes: MAX_EMAIL_JSON_BYTES,
  });
  if (!parsed.ok) return parsed.response;
  const payload = parsed.value;

  try {
    const receive =
      dependencies.receive ??
      (async (actor, body) => {
        const { receiveInboundEmail, requireInboundActor } = await import("@/lib/inbound");
        await requireInboundActor(actor, "feedback.ingest");
        return receiveInboundEmail({ payload: body, principal: actor });
      });
    const email = await receive(principal, payload);
    if (isDiscardedInboundEmail(email)) {
      return emailJson(
        {
          discarded: true,
          object: "email",
          reason: email.reason,
        },
        202,
      );
    }
    return emailJson({ id: email.id, object: "email" }, email.replayed ? 200 : 201);
  } catch (error) {
    return inboundFailure(error);
  }
}

export async function handleListReceivedEmailsRequest(
  request: Request,
  dependencies: InboundHttpDependencies,
): Promise<Response> {
  const principal = await dependencies.authenticate(request);
  if (!principal) return unauthorized();
  const denied = scopeDenied(principal, "messages.read");
  if (denied) return denied;

  try {
    const list =
      dependencies.list ??
      (async (actor, page) => {
        const { listReceivedEmails } = await import("@/lib/inbound");
        return listReceivedEmails({
          ...page,
          actorUserId: actor.actorUserId,
          environment: actor.environment,
          orgId: actor.orgId,
        });
      });
    const query = new URL(request.url).searchParams;
    const after = query.get("after");
    const limit = query.get("limit");
    const emails = await list(principal, {
      ...(after ? { after } : {}),
      ...(limit ? { limit: /^\d+$/.test(limit) ? Number(limit) : Number.NaN } : {}),
    });
    return emailJson({ data: emails.map(inboundEmailSummaryApiBody), object: "list" }, 200);
  } catch (error) {
    return inboundFailure(error);
  }
}

export async function handleGetReceivedEmailRequest(
  request: Request,
  receivedEmailId: string,
  dependencies: InboundHttpDependencies,
): Promise<Response> {
  const principal = await dependencies.authenticate(request);
  if (!principal) return unauthorized();
  const denied = scopeDenied(principal, "messages.read");
  if (denied) return denied;

  try {
    const get =
      dependencies.get ??
      (async (actor, id) => {
        const { getReceivedEmail } = await import("@/lib/inbound");
        return getReceivedEmail({
          actorUserId: actor.actorUserId,
          environment: actor.environment,
          orgId: actor.orgId,
          receivedEmailId: id,
        });
      });
    const email = await get(principal, receivedEmailId);
    return emailJson(inboundEmailApiBody(email), 200);
  } catch (error) {
    return inboundFailure(error);
  }
}

function serializeReceivedAttachment(
  attachment: ReceivedEmailAttachmentRecord,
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

async function signReceivedAttachmentUrls(
  attachments: ReceivedEmailAttachmentRecord[],
  origin: string,
): Promise<ReturnType<typeof serializeReceivedAttachment>[]> {
  if (attachments.length === 0) return [];
  const { resolveShareOrigin, signReceivedAttachmentDownloadUrl } = await import(
    "@/lib/message-sharing"
  );
  const baseUrl = resolveShareOrigin(origin);
  return attachments.map((attachment) =>
    serializeReceivedAttachment(
      attachment,
      signReceivedAttachmentDownloadUrl({
        attachmentId: attachment.id,
        baseUrl,
        receivedEmailId: attachment.receivedEmailId,
      }).url,
    ),
  );
}

export async function handleListReceivedEmailAttachmentsRequest(
  request: Request,
  receivedEmailId: string,
  dependencies: InboundHttpDependencies,
): Promise<Response> {
  const principal = await dependencies.authenticate(request);
  if (!principal) return unauthorized();
  const denied = scopeDenied(principal, "messages.read");
  if (denied) return denied;

  try {
    const list =
      dependencies.listAttachments ??
      (async (actor, id) => {
        const { listReceivedEmailAttachments } = await import("@/lib/inbound");
        return listReceivedEmailAttachments({
          actorUserId: actor.actorUserId,
          environment: actor.environment,
          orgId: actor.orgId,
          receivedEmailId: id,
        });
      });
    const attachments = await list(principal, receivedEmailId);
    const origin = new URL(request.url).origin;
    const data = await signReceivedAttachmentUrls(attachments, origin);
    return emailJson({ data, object: "list" }, 200);
  } catch (error) {
    return inboundFailure(error);
  }
}

export async function handleGetReceivedEmailAttachmentRequest(
  request: Request,
  receivedEmailId: string,
  attachmentId: string,
  dependencies: InboundHttpDependencies,
): Promise<Response> {
  const principal = await dependencies.authenticate(request);
  if (!principal) return unauthorized();
  const denied = scopeDenied(principal, "messages.read");
  if (denied) return denied;

  try {
    const get =
      dependencies.getAttachment ??
      (async (actor, id, attachment) => {
        const { getReceivedEmailAttachment } = await import("@/lib/inbound");
        return getReceivedEmailAttachment({
          actorUserId: actor.actorUserId,
          attachmentId: attachment,
          environment: actor.environment,
          orgId: actor.orgId,
          receivedEmailId: id,
        });
      });
    const attachment = await get(principal, receivedEmailId, attachmentId);
    const origin = new URL(request.url).origin;
    const [serialized] = await signReceivedAttachmentUrls([attachment], origin);
    return emailJson(serialized, 200);
  } catch (error) {
    return inboundFailure(error);
  }
}
