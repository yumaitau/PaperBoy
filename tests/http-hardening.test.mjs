import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import {
  apiKeyApiServices,
  handleCreateApiKeyRequest,
  handleGetApiKeyRequest,
  handleListApiKeysRequest,
  handleRevokeApiKeyRequest,
  handleUpdateApiKeyRequest,
} from "../src/lib/api-key-http.ts";
import { attachmentDownloadResponse } from "../src/lib/attachment-download.ts";
import { AudienceError } from "../src/lib/audience-core.ts";
import {
  handleCreateAudienceRequest,
  handleCreateContactRequest as handleCreateAudienceContactRequest,
  handleDeleteAudienceRequest,
  handleDeleteContactRequest as handleDeleteAudienceContactRequest,
  handleGetAudienceRequest,
  handleGetContactRequest as handleGetAudienceContactRequest,
  handleImportContactsRequest,
  handleListAudiencesRequest,
  handleListContactsRequest as handleListAudienceContactsRequest,
  handleUpdateAudienceRequest,
  handleUpdateContactRequest as handleUpdateAudienceContactRequest,
} from "../src/lib/audience-http.ts";
import {
  handleCreateAutomationRequest,
  handleDeleteAutomationRequest,
  handleDuplicateAutomationRequest,
  handleGetAutomationRequest,
  handleGetAutomationRunRequest,
  handleListAutomationRunsRequest,
  handleListAutomationsRequest,
  handleStopAutomationRequest,
  handleUpdateAutomationRequest,
} from "../src/lib/automation-http.ts";
import { AuthorizationError } from "../src/lib/authorization.ts";
import {
  handleCancelBroadcastRequest,
  handleCreateBroadcastRequest,
  handleDeleteBroadcastRequest,
  handleGetBroadcastRequest,
  handleListBroadcastClickedLinksRequest,
  handleListBroadcastRecipientsRequest,
  handleListBroadcastsRequest,
  handlePauseBroadcastRequest,
  handleResumeBroadcastRequest,
  handleSendBroadcastRequest,
  handleUpdateBroadcastRequest,
} from "../src/lib/broadcast-http.ts";
import { handleClickTrackingRedirectRequest } from "../src/lib/click-tracking-http.ts";
import {
  handleCreateEventRequest,
  handleDeleteEventRequest,
  handleGetEventRequest,
  handleListEventsRequest,
  handleSendEventRequest,
  handleUpdateEventRequest,
} from "../src/lib/custom-event-http.ts";
import { handleSendEmailBatchRequest } from "../src/lib/email-batch-http.ts";
import {
  handleGetReceivedEmailRequest,
  handleListReceivedEmailAttachmentsRequest,
} from "../src/lib/inbound-http.ts";
import {
  handleGetLogRequest,
  handleListLogsRequest,
} from "../src/lib/log-http.ts";
import {
  handleCancelMessageRequest,
  handleGetEmailMetricsRequest,
  handleGetMessageAttachmentRequest,
  handleGetMessageRequest,
  handleGetSharedEmailRequest,
  handleListMessageAttachmentsRequest,
  handleListMessageEventsRequest,
  handleListMessagesRequest,
  handleRescheduleMessageRequest,
  handleShareEmailRequest,
} from "../src/lib/message-http.ts";
import { MessageStatusError } from "../src/lib/message-status-core.ts";
import {
  handleGetOpenTrackingRequest,
  handleUpdateOpenTrackingRequest,
} from "../src/lib/open-tracking-http.ts";
import {
  handleGetOutboundProvidersRequest,
  handleTestOutboundProviderRequest,
  handleUpdateOutboundProvidersRequest,
} from "../src/lib/outbound-provider-http.ts";
import {
  handleGetRateLimitsRequest,
  handleUpdateRateLimitsRequest,
} from "../src/lib/rate-limit-http.ts";
import { MAX_CONTACT_CSV_BYTES, SegmentError } from "../src/lib/segment-core.ts";
import {
  handleAddContactToSegmentRequest,
  handleCreateContactImportRequest,
  handleCreateContactPropertyRequest,
  handleCreateContactRequest,
  handleCreateSegmentRequest,
  handleCreateTopicRequest,
  handleDeleteContactPropertyRequest,
  handleDeleteContactRequest,
  handleDeleteSegmentRequest,
  handleDeleteTopicRequest,
  handleGetContactImportRequest,
  handleGetContactPropertyRequest,
  handleGetContactRequest,
  handleGetSegmentRequest,
  handleGetTopicRequest,
  handleListContactImportsRequest,
  handleListContactPropertiesRequest,
  handleListContactSegmentsRequest,
  handleListContactTopicsRequest,
  handleListContactsRequest,
  handleListSegmentsRequest,
  handleListTopicsRequest,
  handleRemoveContactFromSegmentRequest,
  handleRemoveContactTopicRequest,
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
  handleDeleteSuppressionRequest,
  handleGetSuppressionRequest,
  handleImportSuppressionsRequest,
  handleListSuppressionsRequest,
  handleUpdateSuppressionRequest,
} from "../src/lib/suppression-http.ts";
import {
  handleDeleteTemplateRequest,
  handleDuplicateTemplateRequest,
  handleGetTemplateRequest,
  handleListTemplatesRequest,
  handlePublishTemplateRequest,
} from "../src/lib/template-http.ts";
import {
  handleConfigureWebhookRequest,
  handleCreateWebhookRequest,
  handleDeleteWebhookRequest,
  handleGetWebhookByIdRequest,
  handleGetWebhookEventRequest,
  handleGetWebhookRequest,
  handleListWebhookEventAttemptsRequest,
  handleListWebhookEventsRequest,
  handleListWebhooksRequest,
  handleReplayWebhookEventRequest,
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
  assert.equal(response.headers.get("x-content-type-options"), "nosniff");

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

  const found = await handleGetSharedEmailRequest("tok", async () => ({
    createdAt: new Date("2026-10-01T00:00:00.000Z"),
    expiresAt: new Date("2026-10-02T00:00:00.000Z"),
    from: "sender@example.com",
    html: "<p>Hello</p>",
    id: messageId,
    subject: "Shared",
    text: "Hello",
    to: ["reader@example.net"],
  }));
  assert.equal(found.status, 200);
  assert.equal(found.headers.get("referrer-policy"), "no-referrer");

  const unavailable = await handleGetSharedEmailRequest("tok", async () => {
    throw new ShareConfigurationError();
  });
  assert.equal(unavailable.status, 503);
  assert.equal(unavailable.headers.get("referrer-policy"), "no-referrer");
  assert.equal((await unavailable.json()).error.code, "share_unavailable");

  const missing = await handleGetSharedEmailRequest("tok", async () => {
    throw new MessageStatusError("MESSAGE_NOT_FOUND");
  });
  assert.equal(missing.status, 404);
  assert.equal(missing.headers.get("referrer-policy"), "no-referrer");
  assert.equal((await missing.json()).error.code, "not_found");

  const unexpected = await handleGetSharedEmailRequest("tok", async () => {
    throw new Error("database unavailable");
  });
  assert.equal(unexpected.status, 500);
  assert.equal(unexpected.headers.get("referrer-policy"), "no-referrer");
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

  // Control characters and whitespace-only values must survive to parseMetricsQuery rather than being stripped by .trim().
  let rawSeen = null;
  await handleGetEmailMetricsRequest(
    new Request(
      "https://paperboy.test/api/v1/emails/metrics?email_id=11111111-1111-4111-8111-111111111111%0A&metrics=%20",
    ),
    {
      authenticate: async () => principal,
      services: {
        metrics: async (_principal, query) => {
          rawSeen = query;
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
  assert.deepEqual(rawSeen, {
    email_id: "11111111-1111-4111-8111-111111111111\n",
    metrics: " ",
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
    assert.equal(response.headers.get("cache-control"), "no-store", `${label} cache-control`);
    assert.equal(response.headers.get("x-content-type-options"), "nosniff", `${label} nosniff`);
    assert.equal((await response.json()).error.code, "forbidden", `${label} error code`);
  }
});

test("read, delete, and action HTTP handlers enforce API key scopes before calling services and set nosniff", async () => {
  const id = "33333333-3333-4333-8333-333333333333";
  const ungrantedPrincipal = { ...principal, scopes: [] };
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
    authenticate: async () => ungrantedPrincipal,
    services: unreachableServices,
  };
  const req = (method = "GET") =>
    new Request(`https://paperboy.test/api/v1/resource/${id}`, { method });

  const checks = [
    ["apiKeys.list", () => handleListApiKeysRequest(req("GET"), deps)],
    ["apiKeys.get", () => handleGetApiKeyRequest(req("GET"), id, deps)],
    ["apiKeys.revoke", () => handleRevokeApiKeyRequest(req("DELETE"), id, deps)],
    ["audiences.list", () => handleListAudiencesRequest(req("GET"), deps)],
    ["audiences.get", () => handleGetAudienceRequest(req("GET"), id, deps)],
    ["audiences.delete", () => handleDeleteAudienceRequest(req("DELETE"), id, deps)],
    ["audiences.listContacts", () => handleListAudienceContactsRequest(req("GET"), id, deps)],
    ["audiences.getContact", () => handleGetAudienceContactRequest(req("GET"), id, id, deps)],
    ["audiences.deleteContact", () => handleDeleteAudienceContactRequest(req("DELETE"), id, id, deps)],
    ["automations.list", () => handleListAutomationsRequest(req("GET"), deps)],
    ["automations.get", () => handleGetAutomationRequest(req("GET"), id, deps)],
    ["automations.delete", () => handleDeleteAutomationRequest(req("DELETE"), id, deps)],
    ["automations.duplicate", () => handleDuplicateAutomationRequest(req("POST"), id, deps)],
    ["automations.stop", () => handleStopAutomationRequest(req("POST"), id, deps)],
    ["automations.listRuns", () => handleListAutomationRunsRequest(req("GET"), id, deps)],
    ["automations.getRun", () => handleGetAutomationRunRequest(req("GET"), id, id, deps)],
    ["broadcasts.list", () => handleListBroadcastsRequest(req("GET"), deps)],
    ["broadcasts.get", () => handleGetBroadcastRequest(req("GET"), id, deps)],
    ["broadcasts.pause", () => handlePauseBroadcastRequest(req("POST"), id, deps)],
    ["broadcasts.resume", () => handleResumeBroadcastRequest(req("POST"), id, deps)],
    ["broadcasts.cancel", () => handleCancelBroadcastRequest(req("POST"), id, deps)],
    ["broadcasts.delete", () => handleDeleteBroadcastRequest(req("DELETE"), id, deps)],
    ["broadcasts.listRecipients", () => handleListBroadcastRecipientsRequest(req("GET"), id, deps)],
    ["broadcasts.listClickedLinks", () => handleListBroadcastClickedLinksRequest(req("GET"), id, deps)],
    ["events.list", () => handleListEventsRequest(req("GET"), deps)],
    ["events.get", () => handleGetEventRequest(req("GET"), id, deps)],
    ["events.delete", () => handleDeleteEventRequest(req("DELETE"), id, deps)],
    ["logs.list", () => handleListLogsRequest(req("GET"), deps)],
    ["logs.get", () => handleGetLogRequest(req("GET"), id, deps)],
    ["messages.get", () => handleGetMessageRequest(req("GET"), id, deps)],
    ["messages.list", () => handleListMessagesRequest(req("GET"), deps)],
    ["messages.cancel", () => handleCancelMessageRequest(req("POST"), id, deps)],
    ["messages.listEvents", () => handleListMessageEventsRequest(req("GET"), id, deps)],
    ["messages.listAttachments", () => handleListMessageAttachmentsRequest(req("GET"), id, deps)],
    ["messages.getAttachment", () => handleGetMessageAttachmentRequest(req("GET"), id, id, deps)],
    ["messages.metrics", () => handleGetEmailMetricsRequest(req("GET"), deps)],
    ["openTracking.get", () => handleGetOpenTrackingRequest(req("GET"), deps)],
    ["outboundProviders.get", () => handleGetOutboundProvidersRequest(req("GET"), deps)],
    ["rateLimits.get", () => handleGetRateLimitsRequest(req("GET"), deps)],
    ["segments.list", () => handleListSegmentsRequest(req("GET"), deps)],
    ["segments.get", () => handleGetSegmentRequest(req("GET"), id, deps)],
    ["segments.delete", () => handleDeleteSegmentRequest(req("DELETE"), id, deps)],
    ["topics.list", () => handleListTopicsRequest(req("GET"), deps)],
    ["topics.get", () => handleGetTopicRequest(req("GET"), id, deps)],
    ["topics.delete", () => handleDeleteTopicRequest(req("DELETE"), id, deps)],
    ["contactProperties.list", () => handleListContactPropertiesRequest(req("GET"), deps)],
    ["contactProperties.get", () => handleGetContactPropertyRequest(req("GET"), id, deps)],
    ["contactProperties.delete", () => handleDeleteContactPropertyRequest(req("DELETE"), id, deps)],
    ["contacts.list", () => handleListContactsRequest(req("GET"), deps)],
    ["contacts.get", () => handleGetContactRequest(req("GET"), id, deps)],
    ["contacts.delete", () => handleDeleteContactRequest(req("DELETE"), id, deps)],
    ["contacts.addToSegment", () => handleAddContactToSegmentRequest(req("POST"), id, id, deps)],
    ["contacts.removeFromSegment", () => handleRemoveContactFromSegmentRequest(req("DELETE"), id, id, deps)],
    ["contacts.removeTopic", () => handleRemoveContactTopicRequest(req("DELETE"), id, id, deps)],
    ["contacts.listImports", () => handleListContactImportsRequest(req("GET"), deps)],
    ["contacts.getImport", () => handleGetContactImportRequest(req("GET"), id, deps)],
    ["contacts.listSegments", () => handleListContactSegmentsRequest(req("GET"), id, deps)],
    ["contacts.listTopics", () => handleListContactTopicsRequest(req("GET"), id, deps)],
    ["suppressions.list", () => handleListSuppressionsRequest(req("GET"), deps)],
    ["suppressions.get", () => handleGetSuppressionRequest(req("GET"), id, deps)],
    ["suppressions.delete", () => handleDeleteSuppressionRequest(req("DELETE"), id, deps)],
    ["templates.list", () => handleListTemplatesRequest(req("GET"), deps)],
    ["templates.get", () => handleGetTemplateRequest(req("GET"), id, deps)],
    ["templates.delete", () => handleDeleteTemplateRequest(req("DELETE"), id, deps)],
    ["templates.publish", () => handlePublishTemplateRequest(req("POST"), id, deps)],
    ["templates.duplicate", () => handleDuplicateTemplateRequest(req("POST"), id, deps)],
    ["webhooks.get", () => handleGetWebhookRequest(req("GET"), deps)],
    ["webhooks.list", () => handleListWebhooksRequest(req("GET"), deps)],
    ["webhooks.getById", () => handleGetWebhookByIdRequest(req("GET"), id, deps)],
    ["webhooks.delete", () => handleDeleteWebhookRequest(req("DELETE"), id, deps)],
    ["webhooks.listEvents", () => handleListWebhookEventsRequest(req("GET"), id, deps)],
    ["webhooks.getEvent", () => handleGetWebhookEventRequest(req("GET"), id, id, deps)],
    ["webhooks.replayEvent", () => handleReplayWebhookEventRequest(req("POST"), id, id, deps)],
    ["webhooks.listEventAttempts", () => handleListWebhookEventAttemptsRequest(req("GET"), id, id, deps)],
  ];

  for (const [label, invoke] of checks) {
    const response = await invoke();
    assert.equal(response.status, 403, `${label} should fail with 403 when scope is missing`);
    assert.equal(response.headers.get("cache-control"), "no-store", `${label} cache-control`);
    assert.equal(response.headers.get("x-content-type-options"), "nosniff", `${label} nosniff`);
    assert.equal((await response.json()).error.code, "forbidden", `${label} error code`);
  }

  const unauthBroadcast = await handleListBroadcastsRequest(req("GET"), {
    authenticate: async () => null,
    services: unreachableServices,
  });
  assert.equal(unauthBroadcast.status, 401);
  assert.equal(unauthBroadcast.headers.get("x-content-type-options"), "nosniff");
  assert.equal(unauthBroadcast.headers.get("cache-control"), "no-store");
});

test("CSV imports cancel request streams on 415 and malformed UTF-8, and MCP route hardens auth/origin errors", async () => {
  const id = "33333333-3333-4333-8333-333333333333";
  const streamRequest = (contentType, chunks) => {
    let cancelled = false;
    let index = 0;
    const body = new ReadableStream({
      pull(controller) {
        if (index < chunks.length) {
          controller.enqueue(chunks[index++]);
        } else {
          controller.close();
        }
      },
      cancel() {
        cancelled = true;
      },
    });
    return {
      isCancelled: () => cancelled,
      request: new Request(`https://paperboy.test/api/v1/import`, {
        body,
        duplex: "half",
        headers: { "Content-Type": contentType },
        method: "POST",
      }),
    };
  };

  const unreachableServices = new Proxy(
    {},
    {
      get() {
        return async () => {
          assert.fail("service must not run on 415 or malformed UTF-8");
        };
      },
    },
  );
  const deps = {
    authenticate: async () => principal,
    services: unreachableServices,
  };

  // 415 unsupported media type cancels body stream
  const aud415 = streamRequest("application/json", [new Uint8Array([123, 125])]);
  const aud415Res = await handleImportContactsRequest(aud415.request, id, deps);
  assert.equal(aud415Res.status, 415);
  assert.equal(aud415.isCancelled(), true);

  const sup415 = streamRequest("application/json", [new Uint8Array([123, 125])]);
  const sup415Res = await handleImportSuppressionsRequest(sup415.request, deps);
  assert.equal(sup415Res.status, 415);
  assert.equal(sup415.isCancelled(), true);

  // Mid-stream invalid UTF-8 cancels reader and returns 422
  const audBadUtf8 = streamRequest("text/csv", [
    new Uint8Array([0xff, 0xfe]),
    new Uint8Array([65, 66, 67]),
  ]);
  const audUtf8Res = await handleImportContactsRequest(audBadUtf8.request, id, deps);
  assert.equal(audUtf8Res.status, 422);
  assert.equal(audBadUtf8.isCancelled(), true);

  const supBadUtf8 = streamRequest("text/csv", [
    new Uint8Array([0xff, 0xfe]),
    new Uint8Array([65, 66, 67]),
  ]);
  const supUtf8Res = await handleImportSuppressionsRequest(supBadUtf8.request, deps);
  assert.equal(supUtf8Res.status, 422);
  assert.equal(supBadUtf8.isCancelled(), true);

  const mcpRoute = await readFile(
    new URL("../src/app/api/mcp/route.ts", import.meta.url),
    "utf8",
  );
  assert.match(mcpRoute, /if \(rejectsOrigin\(request\)\) \{\s*await request\.body\?\.cancel\(\)/);
  assert.match(mcpRoute, /principal = await authenticateApiRequest\(request\);[\s\S]*status: 500/);
  assert.match(mcpRoute, /headers\.delete\("transfer-encoding"\)/);

  // Early 401/403 rejections cancel streaming bodies on inbound, provider-event, and contact-import endpoints.
  const { handleReceiveInboundEmailRequest } = await import("../src/lib/inbound-http.ts");
  const { handleIngestOutboundProviderEventRequest } = await import(
    "../src/lib/outbound-provider-event-http.ts"
  );
  const { readBoundedBytes } = await import("../src/lib/request-json.ts");

  const inb401 = streamRequest("application/json", [new Uint8Array([123, 125])]);
  assert.equal(
    (await handleReceiveInboundEmailRequest(inb401.request, {
      authenticate: async () => null,
      receive: async () => assert.fail("must not run"),
    })).status,
    401,
  );
  assert.equal(inb401.isCancelled(), true);

  const prov403 = streamRequest("application/json", [new Uint8Array([123, 125])]);
  assert.equal(
    (await handleIngestOutboundProviderEventRequest(prov403.request, "aws-ses", {
      authenticate: async () => ({ ...principal, scopes: ["messages.read"] }),
      ingest: async () => assert.fail("must not run"),
    })).status,
    403,
  );
  assert.equal(prov403.isCancelled(), true);

  const seg403 = streamRequest("multipart/form-data; boundary=x", [new Uint8Array([45, 45])]);
  assert.equal(
    (await handleCreateContactImportRequest(seg403.request, {
      authenticate: async () => ({ ...principal, scopes: ["messages.read"] }),
      services: unreachableServices,
    })).status,
    403,
  );
  assert.equal(seg403.isCancelled(), true);

  // readBoundedBytes cancels reader on mid-stream errors.
  let readErrCancelled = false;
  let readCalls = 0;
  await assert.rejects(
    readBoundedBytes(
      {
        body: {
          getReader: () => ({
            read: async () => {
              readCalls += 1;
              if (readCalls === 1) return { done: false, value: new Uint8Array([1]) };
              throw new Error("stream abort");
            },
            cancel: async () => {
              readErrCancelled = true;
            },
            releaseLock() {},
          }),
        },
        headers: new Headers(),
      },
      { maxBytes: 1024 },
    ),
    (error) => error?.code === "INVALID_JSON",
  );
  assert.equal(readErrCancelled, true);
});

test("core validators and HTTP handlers cap 422 validation issues at 100 entries", async () => {
  const { parseCreateTemplateInput, TemplateError } = await import(
    "../src/lib/template-core.ts"
  );
  const { parseCreateAutomationInput, AutomationError } = await import(
    "../src/lib/automation-core.ts"
  );
  const { parseCreateEventInput, CustomEventError } = await import(
    "../src/lib/custom-event-core.ts"
  );
  const { parseCreateSegmentInput, SegmentError } = await import(
    "../src/lib/segment-core.ts"
  );
  const { parseCreateAudienceInput, AudienceError } = await import(
    "../src/lib/audience-core.ts"
  );
  const { parseCreateSuppressionInput, SuppressionError } = await import(
    "../src/lib/suppression-core.ts"
  );
  const { parseUpdateRateLimitInput, RateLimitSettingsError } = await import(
    "../src/lib/rate-limit-core.ts"
  );
  const { parseUpdateOutboundProvidersInput, OutboundProviderSettingsError } =
    await import("../src/lib/outbound-providers.ts");
  const { handlePreviewTemplateRequest } = await import(
    "../src/lib/template-http.ts"
  );

  const bloated = Object.fromEntries(
    Array.from({ length: 200 }, (_, i) => [`bogus_${i}`, i]),
  );

  for (const [fn, ErrorClass] of [
    [parseCreateTemplateInput, TemplateError],
    [parseCreateAutomationInput, AutomationError],
    [parseCreateEventInput, CustomEventError],
    [parseCreateSegmentInput, SegmentError],
    [parseCreateAudienceInput, AudienceError],
    [parseCreateSuppressionInput, SuppressionError],
    [parseUpdateRateLimitInput, RateLimitSettingsError],
    [parseUpdateOutboundProvidersInput, OutboundProviderSettingsError],
  ]) {
    assert.throws(
      () => fn(bloated),
      (error) =>
        error instanceof ErrorClass &&
        error.code === "VALIDATION_ERROR" &&
        error.issues.length > 0 &&
        error.issues.length <= 100,
    );
  }

  const previewRes = await handlePreviewTemplateRequest(
    new Request("https://paperboy.test/api/v1/templates/id/preview", {
      body: JSON.stringify(bloated),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    }),
    "11111111-1111-4111-8111-111111111111",
    {
      authenticate: async () => principal,
      services: { preview: async () => assert.fail("must not run") },
    },
  );
  assert.equal(previewRes.status, 422);
  assert.equal((await previewRes.json()).error.fields.length, 100);

  const shareRes = await handleShareEmailRequest(
    new Request("https://paperboy.test/api/v1/emails/id/share", {
      body: JSON.stringify(bloated),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    }),
    "11111111-1111-4111-8111-111111111111",
    {
      authenticate: async () => principal,
      services: { share: async () => assert.fail("must not run") },
    },
  );
  assert.equal(shareRes.status, 422);
  assert.equal((await shareRes.json()).error.fields.length, 100);
});

test("all remaining HTTP write handlers cancel request bodies on early 401/403 rejections", async () => {
  const { handleCreateTemplateRequest } = await import("../src/lib/template-http.ts");
  const { handleCreateAutomationRequest } = await import("../src/lib/automation-http.ts");
  const { handleCreateWebhookRequest } = await import("../src/lib/webhook-http.ts");
  const { handleCreateApiKeyRequest } = await import("../src/lib/api-key-http.ts");
  const { handleCreateEventRequest } = await import("../src/lib/custom-event-http.ts");
  const { handleRescheduleMessageRequest } = await import("../src/lib/message-http.ts");
  const { handleUpdateOutboundProvidersRequest } = await import("../src/lib/outbound-provider-http.ts");
  const { handleUpdateRateLimitsRequest } = await import("../src/lib/rate-limit-http.ts");
  const { handleCreateAudienceRequest } = await import("../src/lib/audience-http.ts");
  const { handleCreateSuppressionRequest } = await import("../src/lib/suppression-http.ts");
  const { handleCreateSegmentRequest } = await import("../src/lib/segment-http.ts");

  const makeReq = () => {
    let cancelled = false;
    const body = new ReadableStream({
      cancel() {
        cancelled = true;
      },
      start(controller) {
        controller.enqueue(new TextEncoder().encode("{}"));
      },
    });
    const req = new Request("https://paperboy.test/api/v1/write", {
      body,
      duplex: "half",
      headers: { "Content-Type": "application/json" },
      method: "POST",
    });
    return { isCancelled: () => cancelled, req };
  };
  const noopServices = new Proxy(
    {},
    { get: () => async () => assert.fail("must not reach service") },
  );
  const id = "11111111-1111-4111-8111-111111111111";

  const runners = [
    (req, deps) => handleCreateTemplateRequest(req, deps),
    (req, deps) => handleCreateAutomationRequest(req, deps),
    (req, deps) => handleCreateWebhookRequest(req, deps),
    (req, deps) => handleCreateApiKeyRequest(req, deps),
    (req, deps) => handleCreateEventRequest(req, deps),
    (req, deps) => handleRescheduleMessageRequest(req, id, deps),
    (req, deps) => handleShareEmailRequest(req, id, deps),
    (req, deps) => handleUpdateOutboundProvidersRequest(req, deps),
    (req, deps) => handleUpdateRateLimitsRequest(req, deps),
    (req, deps) => handleCreateAudienceRequest(req, deps),
    (req, deps) => handleCreateSuppressionRequest(req, deps),
    (req, deps) => handleCreateSegmentRequest(req, deps),
  ];

  for (const run of runners) {
    const r401 = makeReq();
    assert.equal(
      (await run(r401.req, { authenticate: async () => null, services: noopServices })).status,
      401,
    );
    assert.equal(r401.isCancelled(), true);

    const r403 = makeReq();
    assert.equal(
      (
        await run(r403.req, {
          authenticate: async () => ({ ...principal, scopes: ["logs.read"] }),
          services: noopServices,
        })
      ).status,
      403,
    );
    assert.equal(r403.isCancelled(), true);
  }
});
