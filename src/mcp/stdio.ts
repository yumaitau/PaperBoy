import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { createPaperBoyMcpServer } from "@/mcp/server";

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

async function main() {
  let rawApiKey = process.env.PAPERBOY_API_KEY;

  if (!rawApiKey || CONTROL_CHARS.test(rawApiKey)) {
    console.error("PaperBoy MCP requires a valid PAPERBOY_API_KEY.");
    process.exitCode = 1;
    return;
  }
  rawApiKey = rawApiKey.trim();
  if (!rawApiKey) {
    console.error("PaperBoy MCP requires a valid PAPERBOY_API_KEY.");
    process.exitCode = 1;
    return;
  }

  let databasePath = process.env.PAPERBOY_LOCAL_DATABASE_PATH;

  if (!databasePath || CONTROL_CHARS.test(databasePath)) {
    console.error(
      "PaperBoy MCP stdio requires PAPERBOY_LOCAL_DATABASE_PATH pointing to a migrated local SQLite database.",
    );
    process.exitCode = 1;
    return;
  }
  databasePath = databasePath.trim();
  if (!databasePath) {
    console.error(
      "PaperBoy MCP stdio requires PAPERBOY_LOCAL_DATABASE_PATH pointing to a migrated local SQLite database.",
    );
    process.exitCode = 1;
    return;
  }

  const [
    { setDatabase },
    { openLocalDatabase },
    { authenticateApiKey },
    { findOrganizationById },
    { paperBoyMcpAudienceServices },
    { paperBoyMcpBroadcastServices },
    { paperBoyMcpDomainServices },
    { paperBoyMcpDeliveryServices },
    { paperBoyMcpEmailServices },
    { paperBoyMcpReceivedEmailServices },
    { paperBoyMcpFeedbackServices },
    { paperBoyMcpInvitationServices },
    { paperBoyMcpOpenTrackingServices },
    { paperBoyMcpOutboundProviderServices },
    { paperBoyMcpRateLimitServices },
    { paperBoyMcpSuppressionServices },
    { paperBoyMcpTemplateServices },
    { paperBoyMcpWebhookServices },
    { paperBoyMcpApiKeyServices },
    { paperBoyMcpSegmentServices },
    { paperBoyMcpEventServices },
    { paperBoyMcpAutomationServices },
    { paperBoyMcpLogServices },
  ] = await Promise.all([
    import("@/db"),
    import("@/db/local"),
    import("@/lib/api-key-auth"),
    import("@/lib/organization-reader"),
    import("@/mcp/audience-services"),
    import("@/mcp/broadcast-services"),
    import("@/mcp/domain-services"),
    import("@/mcp/delivery-services"),
    import("@/mcp/email-services"),
    import("@/mcp/received-email-services"),
    import("@/mcp/feedback-services"),
    import("@/mcp/invitation-services"),
    import("@/mcp/open-tracking-services"),
    import("@/mcp/outbound-provider-services"),
    import("@/mcp/rate-limit-services"),
    import("@/mcp/suppression-services"),
    import("@/mcp/template-services"),
    import("@/mcp/webhook-services"),
    import("@/mcp/api-key-services"),
    import("@/mcp/segment-services"),
    import("@/mcp/event-services"),
    import("@/mcp/automation-services"),
    import("@/mcp/log-services"),
  ]);
  const local = openLocalDatabase(databasePath);
  setDatabase(local.db);
  let closed = false;
  const closeLocal = () => {
    if (closed) return;
    closed = true;
    setDatabase(null);
    local.close();
  };

  try {
    const principal = await authenticateApiKey(rawApiKey);

    if (!principal) {
      closeLocal();
      console.error("PaperBoy MCP could not authenticate the API key.");
      process.exitCode = 1;
      return;
    }

    process.once("exit", closeLocal);
    process.once("SIGINT", () => {
      closeLocal();
      process.exit(0);
    });
    process.once("SIGTERM", () => {
      closeLocal();
      process.exit(0);
    });

    serveStdio(
      () =>
        createPaperBoyMcpServer({
          authorize: () => authenticateApiKey(rawApiKey),
          audiences: paperBoyMcpAudienceServices,
          broadcasts: paperBoyMcpBroadcastServices,
          deliveries: paperBoyMcpDeliveryServices,
          domains: paperBoyMcpDomainServices,
          emails: paperBoyMcpEmailServices,
          feedback: paperBoyMcpFeedbackServices,
          findOrganization: findOrganizationById,
          invitations: paperBoyMcpInvitationServices,
          openTracking: paperBoyMcpOpenTrackingServices,
          outboundProviders: paperBoyMcpOutboundProviderServices,
          rateLimits: paperBoyMcpRateLimitServices,
          receivedEmails: paperBoyMcpReceivedEmailServices,
          suppressions: paperBoyMcpSuppressionServices,
          templates: paperBoyMcpTemplateServices,
          webhooks: paperBoyMcpWebhookServices,
          apiKeys: paperBoyMcpApiKeyServices,
          segments: paperBoyMcpSegmentServices,
          events: paperBoyMcpEventServices,
          automations: paperBoyMcpAutomationServices,
          logs: paperBoyMcpLogServices,
        }),
      {
        onerror: () =>
          console.error("PaperBoy MCP encountered a protocol error."),
      },
    );

    console.error("PaperBoy MCP ready on stdio.");
  } catch (error) {
    closeLocal();
    throw error;
  }
}

void main().catch(() => {
  console.error(
    "PaperBoy MCP failed to start. Check PAPERBOY_LOCAL_DATABASE_PATH, migrations, and PAPERBOY_API_KEY.",
  );
  process.exitCode = 1;
});
