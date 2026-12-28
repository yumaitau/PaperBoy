import assert from "node:assert/strict";
import test from "node:test";

// The graph includes the AWS and MCP SDKs, so a cold module cache can take
// longer than the default 5s to load.
test("the stdio service graph loads outside the Next.js compiler", { timeout: 60_000 }, async () => {
  process.env.DATABASE_URL ??= "postgres://paperboy@127.0.0.1:5433/paperboy";

  const [
    apiKeyAuth,
    organizations,
    audiences,
    broadcasts,
    deliveries,
    domains,
    emails,
    feedback,
    invitations,
    openTracking,
    outboundProviders,
    rateLimits,
    suppressions,
    templates,
    webhooks,
    apiKeys,
    segments,
    events,
    automations,
    logs,
  ] = await Promise.all([
    import("../src/lib/api-key-auth.ts"),
    import("../src/lib/organization-reader.ts"),
    import("../src/mcp/audience-services.ts"),
    import("../src/mcp/broadcast-services.ts"),
    import("../src/mcp/delivery-services.ts"),
    import("../src/mcp/domain-services.ts"),
    import("../src/mcp/email-services.ts"),
    import("../src/mcp/feedback-services.ts"),
    import("../src/mcp/invitation-services.ts"),
    import("../src/mcp/open-tracking-services.ts"),
    import("../src/mcp/outbound-provider-services.ts"),
    import("../src/mcp/rate-limit-services.ts"),
    import("../src/mcp/suppression-services.ts"),
    import("../src/mcp/template-services.ts"),
    import("../src/mcp/webhook-services.ts"),
    import("../src/mcp/api-key-services.ts"),
    import("../src/mcp/segment-services.ts"),
    import("../src/mcp/event-services.ts"),
    import("../src/mcp/automation-services.ts"),
    import("../src/mcp/log-services.ts"),
  ]);

  assert.equal(typeof apiKeyAuth.authenticateApiKey, "function");
  assert.equal(typeof organizations.findOrganizationById, "function");
  assert.equal(typeof audiences.paperBoyMcpAudienceServices.listAudiences, "function");
  assert.equal(typeof broadcasts.paperBoyMcpBroadcastServices.list, "function");
  assert.equal(typeof deliveries.paperBoyMcpDeliveryServices.list, "function");
  assert.equal(typeof domains.paperBoyMcpDomainServices.list, "function");
  assert.equal(typeof emails.paperBoyMcpEmailServices.queue, "function");
  assert.equal(typeof feedback.paperBoyMcpFeedbackServices.ingest, "function");
  assert.equal(typeof invitations.paperBoyMcpInvitationServices.list, "function");
  assert.equal(typeof openTracking.paperBoyMcpOpenTrackingServices.get, "function");
  assert.equal(typeof outboundProviders.paperBoyMcpOutboundProviderServices.get, "function");
  assert.equal(typeof rateLimits.paperBoyMcpRateLimitServices.get, "function");
  assert.equal(typeof suppressions.paperBoyMcpSuppressionServices.list, "function");
  assert.equal(typeof templates.paperBoyMcpTemplateServices.list, "function");
  assert.equal(typeof webhooks.paperBoyMcpWebhookServices.list, "function");
  assert.equal(typeof apiKeys.paperBoyMcpApiKeyServices.list, "function");
  assert.equal(typeof segments.paperBoyMcpSegmentServices.listSegments, "function");
  assert.equal(typeof events.paperBoyMcpEventServices.list, "function");
  assert.equal(typeof automations.paperBoyMcpAutomationServices.list, "function");
  assert.equal(typeof logs.paperBoyMcpLogServices.list, "function");

  const { readFile } = await import("node:fs/promises");
  const stdioEntry = await readFile(
    new URL("../src/mcp/stdio.ts", import.meta.url),
    "utf8",
  );
  assert.match(stdioEntry, /PAPERBOY_LOCAL_DATABASE_PATH/);
  assert.match(stdioEntry, /CONTROL_CHARS\.test\(rawApiKey\)/);
  assert.match(stdioEntry, /CONTROL_CHARS\.test\(databasePath\)/);
  assert.match(stdioEntry, /openLocalDatabase\(databasePath\)/);
  assert.match(stdioEntry, /setDatabase\(local\.db\)/);
});
