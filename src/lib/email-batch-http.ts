import type { ApiKeyPrincipal } from "@/lib/api-key-auth";
import { isKeyScopeGranted } from "@/lib/authorization";
import {
  MAX_EMAIL_BATCH_JSON_BYTES,
  readBoundedJsonOrResponse,
} from "@/lib/request-json";
import { normalizeIdempotencyKey } from "@/lib/email-core";
import {
  describeEmailFailure,
  emailJson,
} from "@/lib/email-http";
import type { QueuedMessageBatchItem } from "@/lib/messages";

export const MAX_BATCH_EMAILS = 100;

type EmailBatchHttpDependencies = {
  authenticate: (request: Request) => Promise<ApiKeyPrincipal | null>;
  queueBatch: (input: {
    idempotencyKey: string | null;
    payloads: unknown[];
    principal: ApiKeyPrincipal;
  }) => Promise<QueuedMessageBatchItem[]>;
};

function invalidBatch(message: string) {
  return emailJson(
    {
      error: {
        code: "batch_validation_error",
        fields: [{ field: "body", message }],
        message: "Correct the batch request and try again.",
      },
    },
    422,
  );
}

export async function handleSendEmailBatchRequest(
  request: Request,
  dependencies: EmailBatchHttpDependencies,
): Promise<Response> {
  const principal = await dependencies.authenticate(request);

  if (!principal) {
    await request.body?.cancel().catch(() => undefined);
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

  if (!isKeyScopeGranted(principal.scopes, "messages.send")) {
    await request.body?.cancel().catch(() => undefined);
    return emailJson(
      {
        error: {
          code: "forbidden",
          message:
            "This API key is not granted the messages.send scope required to send email.",
        },
      },
      403,
    );
  }

  let idempotencyKey: string | null;
  try {
    idempotencyKey = normalizeIdempotencyKey(request.headers.get("Idempotency-Key"));
  } catch (error) {
    await request.body?.cancel().catch(() => undefined);
    const failure = describeEmailFailure(error);
    return emailJson(failure.body, failure.status, failure.headers);
  }

  const parsed = await readBoundedJsonOrResponse(request, {
    maxBytes: MAX_EMAIL_BATCH_JSON_BYTES,
  });
  if (!parsed.ok) return parsed.response;
  const payload = parsed.value;

  if (!Array.isArray(payload)) {
    return invalidBatch("Must be a JSON array of email objects.");
  }

  if (payload.length === 0) {
    return invalidBatch("Provide at least one email.");
  }

  if (payload.length > MAX_BATCH_EMAILS) {
    return invalidBatch(`Provide at most ${MAX_BATCH_EMAILS} emails.`);
  }

  let queued: QueuedMessageBatchItem[];
  try {
    queued = await dependencies.queueBatch({
      idempotencyKey,
      payloads: payload,
      principal,
    });
  } catch (error) {
    const failure = describeEmailFailure(error);
    return emailJson(failure.body, failure.status, failure.headers);
  }
  let hasFailures = false;
  let rateLimitFailures = 0;
  let retryAfterSeconds = 0;
  const data = queued.map((item) => {
    if (item.ok) {
      return { id: item.message.id };
    }

    hasFailures = true;
    const failure = describeEmailFailure(item.error);
    if (failure.status === 429) {
      rateLimitFailures += 1;
      const retryAfter = Number(failure.headers?.["Retry-After"] ?? 0);
      if (Number.isFinite(retryAfter) && retryAfter > 0) {
        retryAfterSeconds = Math.max(retryAfterSeconds, retryAfter);
      }
    }
    return { error: failure.body.error };
  });

  const allRateLimited =
    rateLimitFailures > 0 && rateLimitFailures === queued.length;
  return emailJson(
    { data },
    allRateLimited ? 429 : hasFailures ? 207 : 200,
    retryAfterSeconds > 0
      ? { "Retry-After": String(retryAfterSeconds) }
      : undefined,
  );
}
