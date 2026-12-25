import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import {
  apiKeyApiServices,
  handleCreateApiKeyRequest,
  handleUpdateApiKeyRequest,
} from "../src/lib/api-key-http.ts";
import { attachmentDownloadResponse } from "../src/lib/attachment-download.ts";
import { AudienceError } from "../src/lib/audience-core.ts";
import {
  handleCreateAudienceRequest,
  handleCreateContactRequest as handleCreateAudienceContactRequest,
  handleImportContactsRequest,
  handleUpdateAudienceRequest,
  handleUpdateContactRequest as handleUpdateAudienceContactRequest,
} from "../src/lib/audience-http.ts";
import {
  handleCreateAutomationRequest,
  handleUpdateAutomationRequest,
} from "../src/lib/automation-http.ts";
import { AuthorizationError } from "../src/lib/authorization.ts";
import {
  handleCreateBroadcastRequest,
  handleSendBroadcastRequest,
  handleUpdateBroadcastRequest,
} from "../src/lib/broadcast-http.ts";
import { handleClickTrackingRedirectRequest } from "../src/lib/click-tracking-http.ts";
import {
  handleCreateEventRequest,
  handleSendEventRequest,
  handleUpdateEventRequest,
} from "../src/lib/custom-event-http.ts";
import { handleSendEmailBatchRequest } from "../src/lib/email-batch-http.ts";
import {
  handleGetReceivedEmailRequest,
  handleListReceivedEmailAttachmentsRequest,
} from "../src/lib/inbound-http.ts";
import {
  handleGetEmailMetricsRequest,
  handleGetSharedEmailRequest,
  handleRescheduleMessageRequest,
  handleShareEmailRequest,
} from "../src/lib/message-http.ts";
import { MessageStatusError } from "../src/lib/message-status-core.ts";
import { handleUpdateOpenTrackingRequest } from "../src/lib/open-tracking-http.ts";
import {
  handleTestOutboundProviderRequest,
  handleUpdateOutboundProvidersRequest,
} from "../src/lib/outbound-provider-http.ts";
import { handleUpdateRateLimitsRequest } from "../src/lib/rate-limit-http.ts";
import { MAX_CONTACT_CSV_BYTES, SegmentError } from "../src/lib/segment-core.ts";
import {
  handleCreateContactImportRequest,
  handleCreateContactPropertyRequest,
  handleCreateContactRequest,
  handleCreateSegmentRequest,
  handleCreateTopicRequest,
  handleSetContactTopicRequest,
  handleUpdateContactPropertyRequest,
  handleUpdateContactRequest,
  handleUpdateContactTopicsRequest,
  handleUpdateSegmentRequest,
  handleUpdateTopicRequest,
} from "../src/lib/segment-http.ts";
import { ShareConfigurationError } from "../src/lib/share-links.ts";
import {
  handleCreateSuppressionRequest,
  handleImportSuppressionsRequest,
  handleUpdateSuppressionRequest,
} from "../src/lib/suppression-http.ts";
import {
  handleConfigureWebhookRequest,
  handleCreateWebhookRequest,
  handleUpdateWebhookRequest,
} from "../src/lib/webhook-http.ts";

const principal = {
  actorUserId: "user-1",
  apiKeyId: "11111111-1111-4111-8111-111111111111",
  environment: "live",
  orgId: "22222222-2222-4222-8222-222222222222",
  scopes: null,
};

test("CSV imports accept uppercase Content-Type media types", async () => {
  let audienceCsv = "";
  const audienceResponse = await handleImportContactsRequest(
    new Request("https://paperboy.test/api/v1/audiences/33333333-3333-4333-8333-333333333333/contacts/import", {
      body: "email\nreader@example.net\n",
      headers: { "Content-Type": "TEXT/CSV; charset=utf-8" },
      method: "POST",
    }),
    "33333333-3333-4333-8333-333333333333",
    {
      authenticate: async () => principal,
      services: {
        importContacts: async (_p, _id, csv) => {
          audienceCsv = csv;
          return {
            created: 1,
            importedAt: new Date("2026-10-01T00:00:00.000Z"),
            inputRows: 1,
            unchanged: 0,
            uniqueRows: 1,
            updated: 0,
          };
        },
      },
    },
  );
  assert.equal(audienceResponse.status, 200);
  assert.equal(audienceCsv, "email\nreader@example.net\n");

  let suppressionCsv = "";
  const suppressionResponse = await handleImportSuppressionsRequest(
    new Request("https://paperboy.test/api/v1/suppressions/import", {
      body: "email,reason\nreader@example.net,manual\n",
      headers: { "Content-Type": "Text/CSV; charset=UTF-8" },
      method: "POST",
    }),
    {
      authenticate: async () => principal,
      services: {
        import: async (_p, csv) => {
          suppressionCsv = csv;
          return {
            created: 1,
            importedAt: new Date("2026-10-01T00:00:00.000Z"),
            inputRows: 1,
            unchanged: 0,
            uniqueRows: 1,
            updated: 0,
          };
        },
      },
    },
  );
  assert.equal(suppressionResponse.status, 200);
  assert.equal(suppressionCsv, "email,reason\nreader@example.net,manual\n");
});

test("contact import endpoint maps oversized JSON and multipart uploads to 413 csv_too_large", async () => {
  const dependencies = {
    authenticate: async () => principal,
    services: {
      createContactImport: async () => {
        throw new SegmentError("CSV_TOO_LARGE");
      },
    },
  };

  const jsonResponse = await handleCreateContactImportRequest(
    new Request("https://paperboy.test/api/v1/contacts/imports", {
      body: JSON.stringify({ csv: "email\na@example.net\n" }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    }),
    dependencies,
  );
  assert.equal(jsonResponse.status, 413);
  assert.equal((await jsonResponse.json()).error.code, "csv_too_large");

  const form = new FormData();
  form.set(
    "file",
    new File([new Uint8Array(MAX_CONTACT_CSV_BYTES + 1)], "huge.csv", {
      type: "text/csv",
    }),
  );
  let called = false;
  const multipartResponse = await handleCreateContactImportRequest(
    new Request("https://paperboy.test/api/v1/contacts/imports", {
      body: form,
      method: "POST",
    }),
    {
      authenticate: async () => principal,
      services: {
        createContactImport: async () => {
          called = true;
          throw new Error("should not reach service");
        },
      },
    },
  );
  assert.equal(multipartResponse.status, 413);
  assert.equal((await multipartResponse.json()).error.code, "csv_too_large");
  assert.equal(called, false);
});

test("click-tracking redirects set Cache-Control: no-store and Referrer-Policy: no-referrer", async () => {
  const response = await handleClickTrackingRedirectRequest(
    {
      messageId: "11111111-1111-4111-8111-111111111111",
      signature: "sig",
      targetUrl: "https://example.com/article",
    },
    { record: async () => true },
  );
  assert.equal(response.status, 302);
  assert.equal(response.headers.get("location"), "https://example.com/article");
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(response.headers.get("referrer-policy"), "no-referrer");

  const fallback = await handleClickTrackingRedirectRequest(
    {
      messageId: "11111111-1111-4111-8111-111111111111",
      signature: "sig",
      targetUrl: "javascript:alert(1)",
    },
    { record: async () => true },
  );
  assert.equal(fallback.status, 404);
  assert.equal(fallback.headers.get("cache-control"), "no-store");
  assert.equal(fallback.headers.get("x-content-type-options"), "nosniff");
  assert.equal(fallback.headers.get("content-type"), "text/plain; charset=utf-8");
});

test("email batch catches top-level queueBatch errors into structured HTTP responses", async () => {
  const response = await handleSendEmailBatchRequest(
    new Request("https://paperboy.test/api/v1/emails/batch", {
      body: JSON.stringify([{ from: "a@example.com", subject: "Hi", text: "Body", to: ["b@example.net"] }]),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    }),
    {
      authenticate: async () => principal,
      queueBatch: async () => {
        throw new AuthorizationError("messages.send");
      },
    },
  );
  assert.equal(response.status, 403);
  assert.equal((await response.json()).error.code, "forbidden");
});

test("email share validates request shape, accepts whitespace body, and distinguishes share errors", async () => {
  const messageId = "33333333-3333-4333-8333-333333333333";
  const shareCalls = [];
  const deps = {
    authenticate: async () => principal,
    services: {
      share: async (_principal, _id, input) => {
        shareCalls.push(input);
        return {
          expiresAt: new Date("2026-10-02T00:00:00.000Z"),
          id: messageId,
          url: "https://paperboy.test/share/token",
        };
      },
    },
  };

  const whitespace = await handleShareEmailRequest(
    new Request(`https://paperboy.test/api/v1/emails/${messageId}/share`, {
      body: "   \n  ",
      method: "POST",
    }),
    messageId,
    deps,
  );
  assert.equal(whitespace.status, 200);
  assert.equal(shareCalls.length, 1);

  const typoField = await handleShareEmailRequest(
    new Request(`https://paperboy.test/api/v1/emails/${messageId}/share`, {
      body: JSON.stringify({ expires: "1h" }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    }),
    messageId,
    deps,
  );
  assert.equal(typoField.status, 422);
  assert.equal((await typoField.json()).error.code, "validation_error");

  const nonObject = await handleShareEmailRequest(
    new Request(`https://paperboy.test/api/v1/emails/${messageId}/share`, {
      body: JSON.stringify(["1h"]),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    }),
    messageId,
    deps,
  );
  assert.equal(nonObject.status, 422);

  const unavailable = await handleGetSharedEmailRequest("tok", async () => {
    throw new ShareConfigurationError();
  });
  assert.equal(unavailable.status, 503);
  assert.equal((await unavailable.json()).error.code, "share_unavailable");

  const missing = await handleGetSharedEmailRequest("tok", async () => {
    throw new MessageStatusError("MESSAGE_NOT_FOUND");
  });
  assert.equal(missing.status, 404);
  assert.equal((await missing.json()).error.code, "not_found");

  const unexpected = await handleGetSharedEmailRequest("tok", async () => {
    throw new Error("database unavailable");
  });
  assert.equal(unexpected.status, 500);
  assert.equal((await unexpected.json()).error.code, "internal_error");
});

test("email metrics endpoint aggregates repeated list query parameters", async () => {
  let seenQuery = null;
  const response = await handleGetEmailMetricsRequest(
    new Request(
      "https://paperboy.test/api/v1/emails/metrics?email_id=11111111-1111-4111-8111-111111111111&email_id=22222222-2222-4222-8222-222222222222&metrics=sent&metrics=bounced",
    ),
    {
      authenticate: async () => principal,
      services: {
        metrics: async (_principal, query) => {
          seenQuery = query;
          return {
            data: [],
            endDate: new Date("2026-10-02T00:00:00.000Z"),
            granularity: "daily",
            startDate: new Date("2026-10-01T00:00:00.000Z"),
            timezone: "UTC",
            totals: {},
          };
        },
      },
    },
  );
  assert.equal(response.status, 200);
  assert.deepEqual(seenQuery, {
    email_id:
      "11111111-1111-4111-8111-111111111111,22222222-2222-4222-8222-222222222222",
    metrics: "sent,bounced",
  });
});

test("inbound, broadcast, api-key, and attachment download edge cases fail safely", async () => {
  const noMemberInbound = await handleGetReceivedEmailRequest(
    new Request("https://paperboy.test/api/v1/received-emails/33333333-3333-4333-8333-333333333333"),
    "33333333-3333-4333-8333-333333333333",
    {
      authenticate: async () => principal,
      get: async () => {
        throw new MessageStatusError("MEMBERSHIP_REQUIRED");
      },
    },
  );
  assert.equal(noMemberInbound.status, 403);
  assert.equal((await noMemberInbound.json()).error.code, "membership_required");

  const shareUnavailableInbound = await handleListReceivedEmailAttachmentsRequest(
    new Request("https://paperboy.test/api/v1/received-emails/33333333-3333-4333-8333-333333333333/attachments"),
    "33333333-3333-4333-8333-333333333333",
    {
      authenticate: async () => principal,
      listAttachments: async () => {
        throw new ShareConfigurationError();
      },
    },
  );
  assert.equal(shareUnavailableInbound.status, 503);
  assert.equal((await shareUnavailableInbound.json()).error.code, "share_unavailable");

  const audienceMemberBroadcast = await handleCreateBroadcastRequest(
    new Request("https://paperboy.test/api/v1/broadcasts", {
      body: JSON.stringify({}),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    }),
    {
      authenticate: async () => principal,
      services: {
        create: async () => {
          throw new AudienceError("MEMBERSHIP_REQUIRED");
        },
      },
    },
  );
  assert.equal(audienceMemberBroadcast.status, 403);

  let sendPayload = null;
  const whitespaceSend = await handleSendBroadcastRequest(
    new Request("https://paperboy.test/api/v1/broadcasts/33333333-3333-4333-8333-333333333333/send", {
      body: "  \t\n ",
      method: "POST",
    }),
    "33333333-3333-4333-8333-333333333333",
    {
      authenticate: async () => principal,
      services: {
        send: async (_p, _id, payload) => {
          sendPayload = payload;
          throw new AudienceError("AUDIENCE_EMPTY");
        },
      },
    },
  );
  assert.equal(whitespaceSend.status, 409);
  assert.deepEqual(sendPayload, {});

  assert.throws(
    () =>
      apiKeyApiServices.create(
        { ...principal, scopes: ["messages.read"] },
        { name: "CI", scope: ["messages.send"] },
      ),
    (error) => error instanceof AuthorizationError,
  );
  assert.throws(
    () =>
      apiKeyApiServices.update(
        { ...principal, scopes: ["messages.read"] },
        "33333333-3333-4333-8333-333333333333",
        { name: "CI", expires_at: "2028-01-01T00:00:00Z" },
      ),
    (error) => error instanceof AuthorizationError,
  );

  const sanitizedDownload = attachmentDownloadResponse({
    bytes: new Uint8Array([1, 2, 3]),
    contentType: "text/plain\r\nX-Injected: yes",
    filename: "note.txt",
  });
  assert.equal(
    sanitizedDownload.headers.get("Content-Type"),
    "application/octet-stream",
  );

  const [emailsRoute, propertyRoute] = await Promise.all([
    readFile(new URL("../src/app/api/v1/emails/route.ts", import.meta.url), "utf8"),
    readFile(
      new URL(
        "../src/app/api/v1/contact-properties/[propertyId]/route.ts",
        import.meta.url,
      ),
      "utf8",
    ),
  ]);
  assert.equal((emailsRoute.match(/withApiLog\(/g) ?? []).length, 2);
  assert.equal((propertyRoute.match(/withApiLog\(/g) ?? []).length, 3);
});

test("JSON write handlers enforce API key scope before buffering request bodies", async () => {
  const id = "33333333-3333-4333-8333-333333333333";
  const readOnlyPrincipal = { ...principal, scopes: ["messages.read"] };
  const unreachableServices = new Proxy(
    {},
    {
      get() {
        return async () => {
          assert.fail("service must not run when API key scope is denied");
        };
      },
    },
  );
  const deps = {
    authenticate: async () => readOnlyPrincipal,
    services: unreachableServices,
  };
  const badJsonRequest = (method = "POST") =>
    new Request(`https://paperboy.test/api/v1/resource/${id}`, {
      body: "{not-json",
      headers: { "Content-Type": "application/json" },
      method,
    });

  const checks = [
    ["broadcasts.create", () => handleCreateBroadcastRequest(badJsonRequest("POST"), deps)],
    ["broadcasts.update", () => handleUpdateBroadcastRequest(badJsonRequest("PATCH"), id, deps)],
    ["broadcasts.send", () => handleSendBroadcastRequest(badJsonRequest("POST"), id, deps)],
    ["automations.create", () => handleCreateAutomationRequest(badJsonRequest("POST"), deps)],
    ["automations.update", () => handleUpdateAutomationRequest(badJsonRequest("PATCH"), id, deps)],
    ["events.create", () => handleCreateEventRequest(badJsonRequest("POST"), deps)],
    ["events.update", () => handleUpdateEventRequest(badJsonRequest("PATCH"), id, deps)],
    ["events.send", () => handleSendEventRequest(badJsonRequest("POST"), deps)],
    ["webhooks.configure", () => handleConfigureWebhookRequest(badJsonRequest("PUT"), deps)],
    ["webhooks.create", () => handleCreateWebhookRequest(badJsonRequest("POST"), deps)],
    ["webhooks.update", () => handleUpdateWebhookRequest(badJsonRequest("PATCH"), id, deps)],
    ["openTracking.update", () => handleUpdateOpenTrackingRequest(badJsonRequest("PATCH"), deps)],
    ["rateLimits.update", () => handleUpdateRateLimitsRequest(badJsonRequest("PATCH"), deps)],
    ["outboundProviders.update", () => handleUpdateOutboundProvidersRequest(badJsonRequest("PATCH"), deps)],
    ["outboundProviders.test", () => handleTestOutboundProviderRequest(badJsonRequest("POST"), deps)],
    ["apiKeys.create", () => handleCreateApiKeyRequest(badJsonRequest("POST"), deps)],
    ["apiKeys.update", () => handleUpdateApiKeyRequest(badJsonRequest("PATCH"), id, deps)],
    ["messages.reschedule", () => handleRescheduleMessageRequest(badJsonRequest("PATCH"), id, deps)],
    ["audiences.create", () => handleCreateAudienceRequest(badJsonRequest("POST"), deps)],
    ["audiences.update", () => handleUpdateAudienceRequest(badJsonRequest("PATCH"), id, deps)],
    ["audiences.createContact", () => handleCreateAudienceContactRequest(badJsonRequest("POST"), id, deps)],
    ["audiences.updateContact", () => handleUpdateAudienceContactRequest(badJsonRequest("PATCH"), id, id, deps)],
    ["suppressions.create", () => handleCreateSuppressionRequest(badJsonRequest("POST"), deps)],
    ["suppressions.update", () => handleUpdateSuppressionRequest(badJsonRequest("PATCH"), id, deps)],
    ["segments.create", () => handleCreateSegmentRequest(badJsonRequest("POST"), deps)],
    ["segments.update", () => handleUpdateSegmentRequest(badJsonRequest("PATCH"), id, deps)],
    ["topics.create", () => handleCreateTopicRequest(badJsonRequest("POST"), deps)],
    ["topics.update", () => handleUpdateTopicRequest(badJsonRequest("PATCH"), id, deps)],
    ["contactProperties.create", () => handleCreateContactPropertyRequest(badJsonRequest("POST"), deps)],
    ["contactProperties.update", () => handleUpdateContactPropertyRequest(badJsonRequest("PATCH"), id, deps)],
    ["contacts.create", () => handleCreateContactRequest(badJsonRequest("POST"), deps)],
    ["contacts.update", () => handleUpdateContactRequest(badJsonRequest("PATCH"), id, deps)],
    ["contacts.setTopic", () => handleSetContactTopicRequest(badJsonRequest("PUT"), id, id, deps)],
    ["contacts.updateTopics", () => handleUpdateContactTopicsRequest(badJsonRequest("PATCH"), id, deps)],
  ];

  for (const [label, invoke] of checks) {
    const response = await invoke();
    assert.equal(response.status, 403, `${label} should fail with 403 before parsing JSON`);
    assert.equal((await response.json()).error.code, "forbidden", `${label} error code`);
  }
});
