import type { ApiKeyPrincipal } from "@/lib/api-key-auth";
import { AuthorizationError, requireKeyScope } from "@/lib/authorization";
import { AWS_SES_MAX_EVENT_BYTES } from "@/lib/aws-ses-adapter";
import type { LiveOutboundProvider } from "@/lib/outbound-provider-core";
import { OutboundProviderEventError } from "@/lib/outbound-provider-event-core";
import {
  type OutboundProviderEventIngestionResult,
} from "@/lib/outbound-provider-events";

type Dependencies = {
  authenticate: (request: Request) => Promise<ApiKeyPrincipal | null>;
  ingest: (
    principal: ApiKeyPrincipal,
    provider: LiveOutboundProvider,
    payload: unknown,
  ) => Promise<OutboundProviderEventIngestionResult[]>;
};

function json(data: unknown, status: number, headers?: HeadersInit): Response {
  return Response.json(data, {
    headers: {
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      ...headers,
    },
    status,
  });
}

function failure(error: unknown): Response {
  if (error instanceof AuthorizationError) {
    return json(
      {
        error: {
          code: "forbidden",
          message:
            "The API key creator's current role does not allow provider-event ingestion.",
        },
      },
      403,
    );
  }
  if (error instanceof OutboundProviderEventError) {
    if (error.code === "MESSAGE_DELIVERY_PENDING") {
      return json(
        {
          error: {
            code: "provider_event_message_delivery_pending",
            message:
              "The matched message is still being delivered; retry after delivery completes.",
          },
        },
        503,
        { "Retry-After": "5" },
      );
    }
    const status =
      error.code === "NO_MATCHING_MESSAGE"
        ? 404
        : error.code === "MEMBERSHIP_REQUIRED"
          ? 403
          : 422;
    const code =
      error.code === "NO_MATCHING_MESSAGE"
        ? "provider_event_message_not_found"
        : error.code === "MEMBERSHIP_REQUIRED"
          ? "membership_required"
          : error.code === "UNSUPPORTED_PROVIDER"
            ? "provider_event_unsupported"
            : "provider_event_invalid";
    return json(
      {
        error: {
          code,
          message:
            error.code === "NO_MATCHING_MESSAGE"
              ? "The provider event does not match one message in this organization."
              : error.code === "MEMBERSHIP_REQUIRED"
                ? "Create a new API key from a current organization member."
                : error.code === "UNSUPPORTED_PROVIDER"
                  ? "This provider does not support authenticated event ingestion."
                  : "Provide one valid, bounded outbound-provider event.",
        },
      },
      status,
    );
  }
  console.error("PaperBoy outbound-provider event ingestion failed.");
  return json(
    {
      error: {
        code: "internal_error",
        message: "The outbound-provider event could not be ingested.",
      },
    },
    500,
  );
}

async function requestPayload(request: Request): Promise<unknown | Response> {
  const tooLarge = () =>
    json(
      {
        error: {
          code: "provider_event_too_large",
          message: "Provider events must not exceed 512 KiB.",
        },
      },
      413,
    );
  const invalidJson = () =>
    json(
      { error: { code: "invalid_json", message: "Provide valid JSON." } },
      400,
    );

  const contentLength = request.headers.get("content-length")?.trim();
  if (contentLength && /^\d+$/.test(contentLength)) {
    const declared = Number(contentLength);
    if (!Number.isFinite(declared) || declared > AWS_SES_MAX_EVENT_BYTES) {
      await request.body?.cancel().catch(() => undefined);
      return tooLarge();
    }
  }
  if (!request.body) {
    return invalidJson();
  }
  const reader = request.body.getReader();
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      if (value.byteLength > AWS_SES_MAX_EVENT_BYTES - size) {
        await reader.cancel().catch(() => undefined);
        return tooLarge();
      }
      chunks.push(Buffer.from(value));
      size += value.byteLength;
    }
  } catch {
    await reader.cancel().catch(() => undefined);
    return invalidJson();
  } finally {
    reader.releaseLock();
  }
  if (size === 0) {
    return invalidJson();
  }
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(
      Buffer.concat(chunks, size),
    );
    return JSON.parse(text);
  } catch {
    return invalidJson();
  }
}

export function serializeOutboundProviderEventResults(
  results: OutboundProviderEventIngestionResult[],
) {
  return {
    data: results.map((result) => ({
      created_at: result.createdAt.toISOString(),
      event_id: result.eventId,
      message_id: result.messageId,
      provider: result.provider,
      provider_event_id: result.providerEventId,
      replayed: result.replayed,
      suppression_count: result.suppressionCount,
      type: result.type,
    })),
    protocol_time_zone: "UTC" as const,
  };
}

export async function handleIngestOutboundProviderEventRequest(
  request: Request,
  provider: LiveOutboundProvider,
  dependencies: Dependencies,
): Promise<Response> {
  const principal = await dependencies.authenticate(request);
  if (!principal) {
    await request.body?.cancel().catch(() => undefined);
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
  try {
    requireKeyScope(principal.scopes, "feedback.ingest");
  } catch (error) {
    await request.body?.cancel().catch(() => undefined);
    return failure(error);
  }
  const payload = await requestPayload(request);
  if (payload instanceof Response) return payload;
  try {
    const results = await dependencies.ingest(principal, provider, payload);
    return json(serializeOutboundProviderEventResults(results), 202);
  } catch (error) {
    return failure(error);
  }
}
