import { AWS_SES_MAX_EVENT_BYTES } from "@/lib/aws-ses-adapter";
import {
  AwsSnsVerificationError,
  confirmAwsSnsSubscription,
  verifyAwsSnsEnvelope,
  type AwsSnsEnvelope,
} from "@/lib/aws-sns";
import { providerAwsSesConfiguration } from "@/lib/outbound-provider-configuration";
import { OutboundProviderEventError } from "@/lib/outbound-provider-event-core";
import type { ingestVerifiedOutboundProviderEvent } from "@/lib/outbound-provider-events";

type Dependencies = {
  confirm?: (input: { envelope: AwsSnsEnvelope }) => Promise<void>;
  environment?: Readonly<Record<string, string | undefined>>;
  ingest?: typeof ingestVerifiedOutboundProviderEvent;
  verify?: (input: {
    expectedTopicArn: string;
    payload: unknown;
  }) => Promise<AwsSnsEnvelope>;
};

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function json(
  data: unknown,
  status: number,
  headers?: Record<string, string>,
): Response {
  return Response.json(data, {
    headers: {
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      ...headers,
    },
    status,
  });
}

async function payload(request: Request): Promise<unknown> {
  const length = request.headers.get("content-length")?.trim();
  if (length && /^\d+$/.test(length)) {
    const declared = Number(length);
    if (!Number.isFinite(declared) || declared > AWS_SES_MAX_EVENT_BYTES) {
      await request.body?.cancel().catch(() => undefined);
      throw new OutboundProviderEventError("INVALID_EVENT");
    }
  }
  if (!request.body) {
    throw new OutboundProviderEventError("INVALID_EVENT");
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
        throw new OutboundProviderEventError("INVALID_EVENT");
      }
      chunks.push(Buffer.from(value));
      size += value.byteLength;
    }
    const text = new TextDecoder("utf-8", { fatal: true }).decode(
      Buffer.concat(chunks, size),
    );
    return JSON.parse(text);
  } catch {
    await reader.cancel().catch(() => undefined);
    throw new OutboundProviderEventError("INVALID_EVENT");
  } finally {
    reader.releaseLock();
  }
}

export async function handleAwsSesSnsRequest(
  request: Request,
  orgId: string,
  dependencies: Dependencies = {},
): Promise<Response> {
  if (!UUID_PATTERN.test(orgId)) {
    await request.body?.cancel().catch(() => undefined);
    return json({ accepted: false }, 404);
  }
  let configuration;
  try {
    configuration = providerAwsSesConfiguration({
      environment: dependencies.environment,
      orgId,
    });
  } catch {
    configuration = null;
  }
  if (!configuration?.snsTopicArn) {
    await request.body?.cancel().catch(() => undefined);
    return json({ accepted: false }, 404);
  }
  try {
    const body = await payload(request);
    const envelope = await (dependencies.verify ?? verifyAwsSnsEnvelope)({
      expectedTopicArn: configuration.snsTopicArn,
      payload: body,
    });
    if (envelope.Type === "SubscriptionConfirmation") {
      await (dependencies.confirm ?? confirmAwsSnsSubscription)({ envelope });
      return new Response(null, {
        headers: {
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
        },
        status: 204,
      });
    }
    if (envelope.Type !== "Notification") {
      return new Response(null, {
        headers: {
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
        },
        status: 204,
      });
    }
    const ingest =
      dependencies.ingest ??
      (await import("@/lib/outbound-provider-events"))
        .ingestVerifiedOutboundProviderEvent;
    await ingest({
      orgId,
      payload: body,
      provider: "aws-ses",
    });
    return json({ accepted: true }, 202);
  } catch (error) {
    if (
      error instanceof AwsSnsVerificationError &&
      (error.code === "CERTIFICATE_UNAVAILABLE" || error.code === "CONFIRMATION_FAILED")
    ) {
      // AWS could not be reached for a moment. SNS sends again after a 5xx, but takes
      // a 4xx for final, and the bounce or complaint would be lost.
      return json({ accepted: false }, 503, { "Retry-After": "5" });
    }
    if (error instanceof AwsSnsVerificationError) {
      return json({ accepted: false }, 403);
    }
    if (error instanceof OutboundProviderEventError) {
      if (error.code === "MESSAGE_DELIVERY_PENDING") {
        return json({ accepted: false }, 503, { "Retry-After": "5" });
      }
      return json({ accepted: false }, 422);
    }
    console.error("PaperBoy Amazon SNS event handling failed.");
    return json({ accepted: false }, 500);
  }
}
