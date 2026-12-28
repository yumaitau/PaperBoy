import {
  McpServer,
  type RegisteredTool,
  type StandardSchemaWithJSON,
} from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import type { ApiKeyPrincipal } from "@/lib/api-key-auth";
import { DNS_OPERATOR_GUIDE } from "@/lib/dns-operator-guide";
import type { OrganizationRecord } from "@/lib/organization-reader";
import { protocolTimestamp } from "@/lib/time";
import {
  PAPERBOY_MCP_SCHEMA_VERSION,
  PAPERBOY_MCP_VERSION,
} from "@/mcp/contract";
import { listedBriefly } from "@/mcp/listed-schema";
import {
  PAPERBOY_AUDIENCE_MCP_TOOL_DEFINITIONS,
  PAPERBOY_AUDIENCE_MCP_TOOL_NAMES,
  registerPaperBoyAudienceTools,
  type PaperBoyMcpAudienceServices,
} from "@/mcp/audience-tools";
import {
  PAPERBOY_BROADCAST_MCP_TOOL_DEFINITIONS,
  PAPERBOY_BROADCAST_MCP_TOOL_NAMES,
  registerPaperBoyBroadcastTools,
  type PaperBoyMcpBroadcastServices,
} from "@/mcp/broadcast-tools";
import {
  PAPERBOY_DOMAIN_MCP_TOOL_DEFINITIONS,
  PAPERBOY_DOMAIN_MCP_TOOL_NAMES,
  registerPaperBoyDomainTools,
  type PaperBoyMcpDomainServices,
} from "@/mcp/domain-tools";
import {
  PAPERBOY_DELIVERY_MCP_TOOL_DEFINITIONS,
  PAPERBOY_DELIVERY_MCP_TOOL_NAMES,
  registerPaperBoyDeliveryTools,
  type PaperBoyMcpDeliveryServices,
} from "@/mcp/delivery-tools";
import {
  PAPERBOY_EMAIL_MCP_TOOL_DEFINITIONS,
  PAPERBOY_EMAIL_MCP_TOOL_NAMES,
  registerPaperBoyEmailTools,
  type PaperBoyMcpEmailServices,
} from "@/mcp/email-tools";
import {
  PAPERBOY_RECEIVED_EMAIL_MCP_TOOL_DEFINITIONS,
  PAPERBOY_RECEIVED_EMAIL_MCP_TOOL_NAMES,
  registerPaperBoyReceivedEmailTools,
  type PaperBoyMcpReceivedEmailServices,
} from "@/mcp/received-email-tools";
import {
  PAPERBOY_FEEDBACK_MCP_TOOL_DEFINITIONS,
  PAPERBOY_FEEDBACK_MCP_TOOL_NAMES,
  registerPaperBoyFeedbackTools,
  type PaperBoyMcpFeedbackServices,
} from "@/mcp/feedback-tools";
import {
  PAPERBOY_INVITATION_MCP_TOOL_DEFINITIONS,
  PAPERBOY_INVITATION_MCP_TOOL_NAMES,
  registerPaperBoyInvitationTools,
  type PaperBoyMcpInvitationServices,
} from "@/mcp/invitation-tools";
import {
  PAPERBOY_RATE_LIMIT_MCP_TOOL_DEFINITIONS,
  PAPERBOY_RATE_LIMIT_MCP_TOOL_NAMES,
  registerPaperBoyRateLimitTools,
  type PaperBoyMcpRateLimitServices,
} from "@/mcp/rate-limit-tools";
import {
  PAPERBOY_OPEN_TRACKING_MCP_TOOL_DEFINITIONS,
  PAPERBOY_OPEN_TRACKING_MCP_TOOL_NAMES,
  registerPaperBoyOpenTrackingTools,
  type PaperBoyMcpOpenTrackingServices,
} from "@/mcp/open-tracking-tools";
import {
  PAPERBOY_OUTBOUND_PROVIDER_MCP_TOOL_DEFINITIONS,
  PAPERBOY_OUTBOUND_PROVIDER_MCP_TOOL_NAMES,
  registerPaperBoyOutboundProviderTools,
  type PaperBoyMcpOutboundProviderServices,
} from "@/mcp/outbound-provider-tools";
import {
  PAPERBOY_SUPPRESSION_MCP_TOOL_DEFINITIONS,
  PAPERBOY_SUPPRESSION_MCP_TOOL_NAMES,
  registerPaperBoySuppressionTools,
  type PaperBoyMcpSuppressionServices,
} from "@/mcp/suppression-tools";
import {
  PAPERBOY_TEMPLATE_MCP_TOOL_DEFINITIONS,
  PAPERBOY_TEMPLATE_MCP_TOOL_NAMES,
  registerPaperBoyTemplateTools,
  type PaperBoyMcpTemplateServices,
} from "@/mcp/template-tools";
import {
  PAPERBOY_WEBHOOK_MCP_TOOL_DEFINITIONS,
  PAPERBOY_WEBHOOK_MCP_TOOL_NAMES,
  registerPaperBoyWebhookTools,
  type PaperBoyMcpWebhookServices,
} from "@/mcp/webhook-tools";
import {
  PAPERBOY_API_KEY_MCP_TOOL_DEFINITIONS,
  PAPERBOY_API_KEY_MCP_TOOL_NAMES,
  registerPaperBoyApiKeyTools,
  type PaperBoyMcpApiKeyServices,
} from "@/mcp/api-key-tools";
import {
  PAPERBOY_SEGMENT_MCP_TOOL_DEFINITIONS,
  PAPERBOY_SEGMENT_MCP_TOOL_NAMES,
  registerPaperBoySegmentTools,
  type PaperBoyMcpSegmentServices,
} from "@/mcp/segment-tools";
import {
  PAPERBOY_EVENT_MCP_TOOL_DEFINITIONS,
  PAPERBOY_EVENT_MCP_TOOL_NAMES,
  registerPaperBoyEventTools,
  type PaperBoyMcpEventServices,
} from "@/mcp/event-tools";
import {
  PAPERBOY_AUTOMATION_MCP_TOOL_DEFINITIONS,
  PAPERBOY_AUTOMATION_MCP_TOOL_NAMES,
  registerPaperBoyAutomationTools,
  type PaperBoyMcpAutomationServices,
} from "@/mcp/automation-tools";
import {
  PAPERBOY_LOG_MCP_TOOL_DEFINITIONS,
  PAPERBOY_LOG_MCP_TOOL_NAMES,
  registerPaperBoyLogTools,
  type PaperBoyMcpLogServices,
} from "@/mcp/log-tools";

export { PAPERBOY_MCP_SCHEMA_VERSION, PAPERBOY_MCP_VERSION };

export const PAPERBOY_MCP_TOOL_NAMES = [
  "paperboy_list_capabilities",
  "paperboy_get_account_context",
  ...PAPERBOY_AUDIENCE_MCP_TOOL_NAMES,
  ...PAPERBOY_EMAIL_MCP_TOOL_NAMES,
  ...PAPERBOY_RECEIVED_EMAIL_MCP_TOOL_NAMES,
  ...PAPERBOY_OPEN_TRACKING_MCP_TOOL_NAMES,
  ...PAPERBOY_OUTBOUND_PROVIDER_MCP_TOOL_NAMES,
  ...PAPERBOY_RATE_LIMIT_MCP_TOOL_NAMES,
  ...PAPERBOY_DELIVERY_MCP_TOOL_NAMES,
  ...PAPERBOY_FEEDBACK_MCP_TOOL_NAMES,
  ...PAPERBOY_SUPPRESSION_MCP_TOOL_NAMES,
  ...PAPERBOY_WEBHOOK_MCP_TOOL_NAMES,
  ...PAPERBOY_INVITATION_MCP_TOOL_NAMES,
  ...PAPERBOY_TEMPLATE_MCP_TOOL_NAMES,
  ...PAPERBOY_BROADCAST_MCP_TOOL_NAMES,
  ...PAPERBOY_DOMAIN_MCP_TOOL_NAMES,
  ...PAPERBOY_API_KEY_MCP_TOOL_NAMES,
  ...PAPERBOY_SEGMENT_MCP_TOOL_NAMES,
  ...PAPERBOY_EVENT_MCP_TOOL_NAMES,
  ...PAPERBOY_AUTOMATION_MCP_TOOL_NAMES,
  ...PAPERBOY_LOG_MCP_TOOL_NAMES,
] as const;

export const PAPERBOY_MCP_RESOURCE_URIS = [
  "paperboy://docs/configuration",
  "paperboy://docs/operator-safety",
  "paperboy://docs/dns",
  "paperboy://docs/templates",
  "paperboy://docs/broadcasts",
  "paperboy://docs/jobs",
  "paperboy://docs/webhooks",
  "paperboy://docs/feedback",
  "paperboy://docs/suppressions",
  "paperboy://docs/audiences",
  "paperboy://docs/rate-limits",
  "paperboy://docs/open-tracking",
  "paperboy://docs/outbound-providers",
] as const;

type PaperBoyMcpDependencies = {
  authorize: () => Promise<ApiKeyPrincipal | null>;
  audiences: PaperBoyMcpAudienceServices;
  broadcasts: PaperBoyMcpBroadcastServices;
  deliveries: PaperBoyMcpDeliveryServices;
  domains: PaperBoyMcpDomainServices;
  emails: PaperBoyMcpEmailServices;
  feedback: PaperBoyMcpFeedbackServices;
  findOrganization: (orgId: string) => Promise<OrganizationRecord | null>;
  invitations: PaperBoyMcpInvitationServices;
  now?: () => Date;
  openTracking: PaperBoyMcpOpenTrackingServices;
  outboundProviders: PaperBoyMcpOutboundProviderServices;
  rateLimits: PaperBoyMcpRateLimitServices;
  receivedEmails: PaperBoyMcpReceivedEmailServices;
  suppressions: PaperBoyMcpSuppressionServices;
  templates: PaperBoyMcpTemplateServices;
  webhooks: PaperBoyMcpWebhookServices;
  apiKeys: PaperBoyMcpApiKeyServices;
  segments: PaperBoyMcpSegmentServices;
  events: PaperBoyMcpEventServices;
  automations: PaperBoyMcpAutomationServices;
  logs: PaperBoyMcpLogServices;
};

const emptyInputSchema = z.object({}).strict();

const capabilityOutputSchema = z.object({
  generatedAt: z.iso.datetime({ offset: true }),
  protocolTimeZone: z.literal("UTC"),
  resources: z.array(
    z.object({
      description: z.string(),
      uri: z.string(),
    }),
  ),
  schemaVersion: z.literal(PAPERBOY_MCP_SCHEMA_VERSION),
  tools: z.array(
    z.object({
      description: z.string(),
      mutating: z.boolean(),
      name: z.string(),
      schemaVersion: z.literal(PAPERBOY_MCP_SCHEMA_VERSION),
    }),
  ),
  transports: z.array(z.enum(["streamable-http", "stdio"])),
});

const accountContextOutputSchema = z.object({
  credential: z.object({
    environment: z.enum(["live", "test"]),
  }),
  observedAt: z.iso.datetime({ offset: true }),
  organization: z.object({
    id: z.string().uuid(),
    name: z.string(),
  }),
  protocolTimeZone: z.literal("UTC"),
  schemaVersion: z.literal(PAPERBOY_MCP_SCHEMA_VERSION),
});

const toolAnnotations = {
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
  readOnlyHint: true,
} as const;

const toolDefinitions = [
  {
    description:
      "List the MCP tools, resources, transports, and schema versions available in this PaperBoy build.",
    mutating: false,
    name: PAPERBOY_MCP_TOOL_NAMES[0],
    schemaVersion: PAPERBOY_MCP_SCHEMA_VERSION,
  },
  {
    description:
      "Read the organization and live/test environment bound to the authenticated PaperBoy API key.",
    mutating: false,
    name: PAPERBOY_MCP_TOOL_NAMES[1],
    schemaVersion: PAPERBOY_MCP_SCHEMA_VERSION,
  },
  ...PAPERBOY_AUDIENCE_MCP_TOOL_DEFINITIONS,
  ...PAPERBOY_EMAIL_MCP_TOOL_DEFINITIONS,
  ...PAPERBOY_RECEIVED_EMAIL_MCP_TOOL_DEFINITIONS,
  ...PAPERBOY_OPEN_TRACKING_MCP_TOOL_DEFINITIONS,
  ...PAPERBOY_OUTBOUND_PROVIDER_MCP_TOOL_DEFINITIONS,
  ...PAPERBOY_RATE_LIMIT_MCP_TOOL_DEFINITIONS,
  ...PAPERBOY_DELIVERY_MCP_TOOL_DEFINITIONS,
  ...PAPERBOY_FEEDBACK_MCP_TOOL_DEFINITIONS,
  ...PAPERBOY_SUPPRESSION_MCP_TOOL_DEFINITIONS,
  ...PAPERBOY_WEBHOOK_MCP_TOOL_DEFINITIONS,
  ...PAPERBOY_INVITATION_MCP_TOOL_DEFINITIONS,
  ...PAPERBOY_TEMPLATE_MCP_TOOL_DEFINITIONS,
  ...PAPERBOY_BROADCAST_MCP_TOOL_DEFINITIONS,
  ...PAPERBOY_DOMAIN_MCP_TOOL_DEFINITIONS,
  ...PAPERBOY_API_KEY_MCP_TOOL_DEFINITIONS,
  ...PAPERBOY_SEGMENT_MCP_TOOL_DEFINITIONS,
  ...PAPERBOY_EVENT_MCP_TOOL_DEFINITIONS,
  ...PAPERBOY_AUTOMATION_MCP_TOOL_DEFINITIONS,
  ...PAPERBOY_LOG_MCP_TOOL_DEFINITIONS,
] as const;

const resourceDefinitions = [
  {
    description: "Configure PaperBoy's Streamable HTTP and stdio transports.",
    uri: PAPERBOY_MCP_RESOURCE_URIS[0],
  },
  {
    description: "Operate PaperBoy safely through an agent.",
    uri: PAPERBOY_MCP_RESOURCE_URIS[1],
  },
  {
    description: "Publish and verify PaperBoy SPF and DMARC records.",
    uri: PAPERBOY_MCP_RESOURCE_URIS[2],
  },
  {
    description: "Create and send safe PaperBoy email templates.",
    uri: PAPERBOY_MCP_RESOURCE_URIS[3],
  },
  {
    description: "Create, inspect, pause, resume, and cancel broadcasts.",
    uri: PAPERBOY_MCP_RESOURCE_URIS[4],
  },
  {
    description: "Operate and inspect durable jobs (Cloudflare Queues and the per-minute cron).",
    uri: PAPERBOY_MCP_RESOURCE_URIS[5],
  },
  {
    description: "Configure and verify signed outbound webhooks.",
    uri: PAPERBOY_MCP_RESOURCE_URIS[6],
  },
  {
    description: "Ingest bounces and complaints without resending mail.",
    uri: PAPERBOY_MCP_RESOURCE_URIS[7],
  },
  {
    description: "Manage the organization suppression list safely.",
    uri: PAPERBOY_MCP_RESOURCE_URIS[8],
  },
  {
    description: "Manage permission-based audiences, contacts, and unsubscribe state.",
    uri: PAPERBOY_MCP_RESOURCE_URIS[9],
  },
  {
    description: "Inspect and manage shared organization send-rate limits.",
    uri: PAPERBOY_MCP_RESOURCE_URIS[10],
  },
  {
    description: "Configure privacy-first signed open tracking.",
    uri: PAPERBOY_MCP_RESOURCE_URIS[11],
  },
  {
    description: "Select, inspect, and test outbound provider routing safely.",
    uri: PAPERBOY_MCP_RESOURCE_URIS[12],
  },
] as const;

const configurationDocument = `# PaperBoy MCP configuration

- Remote agents use Streamable HTTP at \`/api/mcp\` with \`Authorization: Bearer <PaperBoy API key>\`.
- Local agents launch \`bun run mcp:stdio\` with \`PAPERBOY_LOCAL_DATABASE_PATH\`, \`PAPERBOY_API_KEY\`, \`PAPERBOY_PUBLIC_URL\`, \`PAPERBOY_UNSUBSCRIBE_SIGNING_KEY\`, \`PAPERBOY_OPEN_TRACKING_SIGNING_KEY\`, and other feature secrets injected through the process environment.
- Never put an API key in a tool argument, URL, command-line argument, source file, or diagnostic log.
- A key is bound to one organization and one environment (\`live\` or \`test\`).
- Audience and contact tools derive organization context from that key and never accept an organization ID.
- Domain mutations re-check the key creator's current organization role.
- Template CRUD re-checks the key creator's current organization role. Sending an existing template is authorized by the active organization-bound API key.
- Template preview renders sample JSON and reports missing required variables without queueing or sending a message.
- Broadcast tools create or update one template-to-audience snapshot without a PaperBoy recipient-count cap, add signed unsubscribe links, check organization suppressions before every enqueue, and expose progress without returning recipient data.
- DKIM tools return public DNS material only. PaperBoy private keys remain encrypted at rest and never enter tool output.
- paperboy_send_email and paperboy_send_email_batch use the same validation, domain authorization, and queue services as their HTTP peers. Optional reply_to is persisted onto the MIME Reply-To header so support-desk plus-addresses can receive answers without replacing From. Single-send idempotencyKey values are scoped to the authenticated API key for 24 hours using D1 UTC instants; identical replays return the original message without another SMTP or Cloudflare submission. Single sends can persist private attachments in R2 (or private local storage) outside D1; batch sends reject them. Tool output never includes attachment content. Test keys always select the test sink; batch results preserve input order and report failures per item.
- paperboy_list_delivery_statuses accepts optional status, domainId, createdAtFrom, createdAtBefore, and limit filters. Date bounds are RFC 3339 UTC instants; tenant and environment always come from the key.
- paperboy_list_message_events returns the same tenant- and environment-scoped ordered timeline as GET /api/v1/emails/:id/events. Delivery status and event tools omit recipients, content, event data, provider payloads, and raw MIME. Owner-only reconstructed MIME remains an explicit console download.
- paperboy_get_webhook and paperboy_configure_webhook are for an organization with one webhook; with several, list them and use the tools that take a webhook ID. A new signing secret is returned only on first creation and is never returned by reads.
- paperboy_list_invitations, paperboy_invite_member, and paperboy_revoke_invitation manage pending organization membership invitations without accepting an organization ID. Invite queues the same live email as the console and returns the queued message ID, not the email body. Revoke stops the emailed link from working.
- paperboy_ingest_feedback accepts a bounded Base64 DSN or ARF, correlates only within the authenticated organization, and never sends a test message.
- Suppression CRUD and CSV import use the same organization blocklist checked before HTTP, MCP, batch, broadcast, SMTP, or Cloudflare delivery can be queued.
- Broadcast creation accepts an audience ID, snapshots active contacts, and adds a PaperBoy-signed unsubscribe URL before the provider-neutral queue.
- Live and test API keys share separate organization-wide D1 rate-limit windows. Read or update overrides with the rate-limit tools; send tools report rate_limit_exceeded with an exact retry delay.
- Outbound-provider tools read and change the organization default or tenant-owned domain overrides, and test one provider without accepting secrets. Every live queue row snapshots the resolved provider; missing credentials fail before insertion and no adapter silently falls back to SMTP.
- Send tools accept either inline subject/body fields or \`template_id\` plus a JSON \`data\` object. Template rendering finishes before provider delivery, so SMTP and Cloudflare Email Sending receive the same rendered subject, HTML, and text.
- Cloudflare Email Routing keeps its own selectors and shares one merged root SPF record. Cloudflare Email Sending owns its DKIM signature; do not pass it a PaperBoy-signed message.
- HTTP authentication is checked on every request. Stdio authentication is checked at startup and again for every tool call.
- Revocation denies the next authenticated HTTP request or stdio tool call. Reconnect with a newly issued key.
`;

const operatorSafetyDocument = `# PaperBoy MCP operator safety

- Treat console, HTTP, and MCP as peer interfaces over the same domain services and authorization rules.
- Do not ask for or pass an organization ID when the key already supplies tenant context.
- Keep stored instants and protocol timestamps in RFC 3339 UTC. Convert only for presentation using an explicit IANA timezone.
- Read state before future mutating tools, preserve idempotency keys, and require human confirmation for destructive operations.
- Tool errors must not expose API keys, secrets, message content, or another organization's state.
- Respect rate_limit_exceeded and its retry delay. Retrying early cannot bypass the organization-wide counter.
- Broadcast cancellation is irreversible. Read progress first and pass explicit confirmation through MCP.
`;

const templateDocument = `# PaperBoy email templates

- Templates belong to the organization bound to the API key. Never pass an organization ID to a template tool.
- A template stores a name, subject, at least one of HTML or plain text, and an explicit list of required variable paths.
- Variables use dotted double-brace paths such as \`{{reader.name}}\`.
- Helpers, sections, expressions, triple braces, and executable template code are rejected.
- Values inserted into HTML are escaped. Subject and plain-text values are interpolated as text.
- Missing optional variables render as empty text. Preview lists missing required variables; sending fails until all required values are supplied.
- Use paperboy_preview_template to render sample JSON without queueing or sending mail.
- Queue email with \`template_id\` and an optional JSON \`data\` object. Do not combine those fields with inline subject, HTML, or text.
- Rendering happens before provider delivery, so Cloudflare Email Sending and SMTP receive the same content.
- Read a template before deleting it, then pass \`confirm: true\` to paperboy_delete_template.
- Stored instants and MCP timestamps are UTC. Console presentation uses the signed-in user's IANA timezone.
`;

const broadcastDocument = `# PaperBoy broadcasts

- Broadcasts belong to the organization bound to the API key. Never pass an organization ID.
- Create accepts one stored template and one tenant-owned audience ID without an application-level contact-count cap. List returns every broadcast owned by the authenticated organization.
- paperboy_update_broadcast changes only a still-scheduled broadcast. Changing audienceId atomically replaces every pending recipient snapshot; changing templateId replaces the frozen template snapshot; scheduledFor moves the scheduled dispatch; the per-minute cron picks it up when due.
- PaperBoy snapshots the template and active contacts, appends a signed unsubscribe link when missing, checks the per-organization suppression table before each enqueue, and uses the same opt-in organization setting to inject one signed open-tracking pixel into future HTML as every other send path.
- Template data contains name, email, contact.name, contact.email, and unsubscribe_url. Opening the link is read-only; the recipient confirms before PaperBoy records the opt-out.
- Progress separates pending, processing, queued, suppressed, failed, and cancelled recipients. Tool output never returns audience addresses or rendered message content.
- Pause stops before the next recipient. Resume processes remaining recipients. Cancel marks every pending recipient cancelled and prevents further claims; an already-processing recipient may finish.
- Queue records remain provider-neutral. SMTP and Cloudflare Email Sending receive the same rendered subject, HTML, and text through the normal job path.
- Stored instants and MCP timestamps are UTC. Console presentation uses the signed-in user's IANA timezone.
`;

const jobsDocument = `# PaperBoy jobs

- Jobs run inside the PaperBoy Cloudflare Worker. A Cloudflare Queue (binding JOBS) carries message, broadcast, and webhook dispatch; D1 remains authoritative state, and a queue message is only a wake-up hint, so duplicate or stale messages are harmless.
- A Cron Trigger runs every minute to reconcile due messages, scheduled broadcasts, webhook retries, and expired leases, and writes the jobs heartbeat. Work scheduled more than 24 hours ahead (the Queues delay cap) is dispatched by this reconcile once it is due.
- Cloudflare Email Sending is the operator default: the Worker's send_email binding (EMAIL) delivers from domains onboarded in Cloudflare Email Sending and listed in PAPERBOY_CLOUDFLARE_EMAIL_SENDER_DOMAINS. Cloudflare remains its own DKIM/ARC signing authority.
- SMTP_URL supplies the operator-default SMTP secret for self-hosted (non-Workers) runs. Per-organization SMTP, Cloudflare Email Service, and Amazon SES variables use a normalized organization UUID suffix. Credentials stay in operator injection and never enter MCP arguments or output.
- SMTP_TLS_MODE defaults to required. smtp:// must negotiate STARTTLS; opportunistic and disabled are weaker opt-ins for controlled environments. smtps:// uses implicit TLS. Raw TCP SMTP cannot run on Workers.
- For local capture, run 'docker compose -f compose.dev.yml up --wait mailpit', use SMTP_URL=smtp://127.0.0.1:1025 with SMTP_TLS_MODE=disabled, and inspect http://127.0.0.1:8025.
- Cloudflare Email Service is also reachable over SMTP with CLOUDFLARE_EMAIL_SMTP_URL=smtps://api_token:<URL-encoded API token>@smtp.mx.cloudflare.net:465 and required TLS when the EMAIL binding is not present.
- Amazon SES remains available as a legacy provider through the regional v2 API with an organization IAM role or access-key pair. A D1 guard shares recipient-per-second and rolling 24-hour capacity across job invocations.
- Attachments are stored in Cloudflare R2 (binding ATTACHMENTS) under the same attachments/ key layout. D1 retains attachment metadata and hashes; reads are integrity-checked.
- Inbound mail arrives through Cloudflare Email Routing: the Worker's email handler stores mail for the unique live organization that owns the envelope recipient domain and rejects unknown recipients. Returned auto-replies and bounce reports are discarded; they do not become email.received.
- Each message stores its resolved provider. Settings changes affect future queue rows only. Missing credentials fail before insertion; if credentials are removed later the row waits for them through its normal retries and never falls back to another provider.
- A message job atomically claims an eligible row with one conditional UPDATE, records 'sending', and holds a five-minute lease. If it exits mid-delivery, reconciliation makes the row claimable again after lease expiry.
- Delivery is at least once. A process exit after a provider accepts a message but before D1 records 'sent' can cause a duplicate, so preserve send idempotency where the provider supports it.
- Retry transient network failures, HTTP 5xx, provider rate limits, and SMTP 4xx with bounded backoff. Quota waits and throttles return to queued without consuming an attempt. A provider refusing PaperBoy itself (missing or rejected credentials, a paused account) uses the same retries. SMTP 550 and other permanent failures move directly to 'failed'. Five real delivery attempts exhaust the retry budget.
- Failure codes and reasons are sanitized before storage. Message bodies, addresses, attachments, credentials, and provider responses never appear in MCP status output.
- Use paperboy_list_delivery_statuses and paperboy_get_delivery_status to inspect queued, sending, sent, and failed records. The list supports status, domainId, and RFC 3339 UTC creation bounds while retaining key-derived tenant and environment scope. Use paperboy_list_message_events for the ordered queued, delivered, deferred, bounced, complained, and opted-in opened timeline. Opened events cannot exist unless that message persisted tracking opt-in. MCP timestamps remain RFC 3339 UTC, and these tools never return MIME or provider-owned signing material.
- Jobs hand the same rendered semantic message to every adapter. SMTP builds MIME at delivery time; Cloudflare Email Sending receives structured, unsigned fields and remains its own signing authority.
- The same Worker also sends queued webhooks. Set PAPERBOY_WEBHOOK_ENCRYPTION_KEY as a Worker secret; without it, webhook rows remain queued.
`;

const webhookDocument = `# PaperBoy signed webhooks

- Set up one organization endpoint with PUT /api/v1/webhooks or paperboy_configure_webhook, and further ones with POST /api/v1/webhooks or paperboy_create_webhook. The generated whsec_ signing secret is shown only in the first successful response; store it immediately in the receiver's secret manager.
- Production endpoints must use HTTPS. Plain HTTP is accepted only for loopback development receivers outside production.
- Each POST uses webhook-id, webhook-timestamp, and webhook-signature headers. Verify HMAC-SHA256 over the exact raw UTF-8 bytes of id.timestamp.body with the Base64-decoded part after whsec_. Reject stale timestamps before parsing JSON.
- The webhook ID is the stable message-event ID and does not change across retries. Timestamp and signature are regenerated for each attempt.
- Any 2xx response completes delivery. Network failures and 408, 429, and 5xx responses retry after one minute, five minutes, thirty minutes, and two hours, then every four hours, 11 attempts in all; other responses fail without retry.
- Outbound event bodies contain type, created_at in RFC 3339 UTC, data.email_id, and data.environment. Inbound email.received also includes to, from, and subject so a support desk can match a plus-address; fetch the body with GET /api/v1/received-emails/:id or paperboy_get_received_email. SMTP, Cloudflare Email Service, and Amazon SES share the outbound event path, including SES deferred delivery events.
- Keep stored instants and protocol timestamps in UTC. Convert only receiver presentation with an explicit IANA timezone.
`;

const feedbackDocument = `# PaperBoy bounce and complaint ingestion

- Use paperboy_ingest_feedback for one Base64 RFC 3464 delivery-status report or RFC 5965 abuse feedback report. The API key creator must remain an organization owner, admin, or agency.
- PaperBoy accepts at most 10 MiB, stores no raw report, and correlates explicit envelope, X-PaperBoy-Message-ID, or Message-ID UUIDs plus the reported recipient to a message in the authenticated organization.
- Prefer header-only reports. Raw reports are untrusted and may contain original content; pass them only through the authenticated tool transport, never a prompt, URL, log, or command argument.
- A 5.x.x failed DSN is a hard bounce and creates a bounced event plus a bounced suppression. A 4.x.x delayed or failed DSN is a soft bounce and creates an event without suppression. An ARF complaint creates a complained event plus a complained suppression.
- Exact report replays are idempotent. Future single, batch, broadcast, HTTP, and MCP sends re-check suppressions and return recipient_suppressed without queueing mail.
- The Postfix pipe uses bun run feedback:ingest with a protected API key file. It reads raw RFC 822 bytes from stdin and never sends mail to test an address.
- Cloudflare Email Sending owns its cf-bounce return path and provider suppression pipeline. Do not replace it. PaperBoy feedback ingestion remains available for reports routed to PaperBoy, while Cloudflare SMTP delivery continues through the same provider-neutral message-event and webhook path.
- Ingestion and MCP timestamps are RFC 3339 UTC. Convert only presentation with an explicit IANA timezone.
`;

const suppressionDocument = `# PaperBoy suppression list

- Suppressions belong to the organization bound to the API key. Never pass an organization ID to a suppression tool.
- paperboy_list_suppressions and paperboy_get_suppression are available to current members. Create, update, and import require an owner, admin, or agency. Delete requires an owner or admin.
- Reasons are manual, unsubscribed, bounced, or complained. The send path returns recipient_suppressed with the reason before inserting a queue row, so the address never reaches SMTP or Cloudflare Email Sending.
- CSV import accepts UTF-8 with an email header and optional reason column, at most 1 MiB and 5,000 data rows. The entire file validates before mutation. Duplicate rows and existing entries keep the strongest reason: complained, then bounced, then unsubscribed, then manual. An unsubscribed import marks matching contacts. Broadcast snapshots skip the whole suppression list. Import Resend unsubscribed contacts and bounce/complaint suppressions through this CSV so PaperBoy does not mail people who already opted out there.
- Read a suppression before deleting it and pass confirm: true. Deletion means the address may receive future mail; it does not modify Cloudflare provider suppressions.
- PaperBoy suppression state is provider-neutral and complements, but does not replace, the Cloudflare-managed cf-bounce and provider suppression pipeline.
- Stored instants and MCP timestamps are RFC 3339 UTC. Console presentation uses the signed-in user's IANA timezone.
`;

const audienceDocument = `# PaperBoy audiences and contacts

- Audiences and contacts belong to the organization bound to the API key. Never pass an organization ID.
- Current members can list and read. Owners, admins, and agencies create, rename, and import. Owners and admins delete.
- PaperBoy imposes no audience-count or contact-count cap. Each CSV import accepts UTF-8 with an email header and optional name column, at most 1 MiB. The complete file validates before mutation.
- paperboy_delete_unsubscribed_contacts requires explicit confirmation, deletes unsubscribed contacts from one audience, and retains organization suppression records.
- Import only contacts who gave the sender permission. PaperBoy does not provide a purchased-list marketplace.
- paperboy_create_broadcast accepts audienceId, snapshots only active contacts who are not on the organization suppression list, and appends a signed unsubscribe link when the template omitted one. Template data includes name, email, contact, and unsubscribe_url. Importing a contact that already has an unsubscribed suppression stores unsubscribed_at.
- Opening an unsubscribe URL is read-only. The recipient must confirm; confirmation sets unsubscribed_at and creates an organization-wide unsubscribed suppression atomically.
- PaperBoy links are HMAC-SHA256 signed with PAPERBOY_UNSUBSCRIBE_SIGNING_KEY and have no provider dependency. SMTP and Cloudflare Email Sending receive the same rendered link and body.
- Cloudflare keeps its independent cf-bounce return path and provider suppression pipeline. PaperBoy unsubscribe state complements it and blocks before provider queue insertion.
- Stored instants and MCP timestamps are RFC 3339 UTC. Console presentation uses the signed-in user's IANA timezone.
`;

const rateLimitDocument = `# PaperBoy organization send-rate limits

- Every accepted message consumes one D1 counter slot for the organization and API-key environment, regardless of which API key, web handler, REST route, MCP transport, batch, or broadcast created it.
- The default caps are PAPERBOY_LIVE_RATE_LIMIT_PER_MINUTE=60 and PAPERBOY_TEST_RATE_LIMIT_PER_MINUTE=600. Both must be whole numbers and the test cap must be higher.
- Current members can read effective settings. Owners, admins, and agencies can set an organization override or pass null to restore an operator default. Tools never accept an organization ID.
- Windows are fixed UTC minutes. A rejected single send returns rate_limit_exceeded with environment, limit, and retryAfterSeconds. HTTP peers return 429 and the same delay in Retry-After.
- Validation failures, suppressions, attachment-storage rollbacks, and idempotent replays do not consume a slot. Parallel inserts serialize on one organization-and-environment counter row.
- A broadcast that reaches the cap waits with its remaining recipients pending and carries on by itself when the window resets.
- Rate limiting happens before the provider queue, so SMTP, Cloudflare Email Sending, and SES have identical organization acceptance behavior. SES additionally enforces regional recipient-per-second and rolling 24-hour quotas at delivery time through shared D1 reservations.
`;

const openTrackingDocument = `# PaperBoy open tracking

- Open tracking is an organization setting and is off by default. Current members can read it; owners, admins, and agencies can change it without passing an organization ID.
- When enabled, PaperBoy adds one signed first-party pixel to each future HTML message. Plain-text messages are never tracked, and queued messages retain the setting captured at creation.
- Two or more valid pixel requests create at most one opened event per message. The event contains no recipient, IP address, user agent, or provider payload.
- An opened event means the pixel was fetched. Security scanners, privacy proxies, and prefetchers can trigger it, so it does not prove a person read the message.
- PAPERBOY_OPEN_TRACKING_SIGNING_KEY is a dedicated Base64-encoded 32-byte key. To replace it, put the new key before the old one with a comma between, or pixels and tracked links in mail already sent stop working. PAPERBOY_PUBLIC_URL supplies their public origin.
- Pixel URLs and stored HTML are provider-neutral. SMTP and Cloudflare Email Service receive the same body; Cloudflare remains its own DKIM and ARC authority.
- Event instants and MCP timestamps are RFC 3339 UTC. Console presentation uses the signed-in user's IANA timezone.
`;

const outboundProviderDocument = `# PaperBoy outbound providers

- Every live message resolves the organization default and optional sending-domain override before queue insertion. The provider ID is snapshotted on the message, so later settings changes never reroute queued mail.
- paperboy_get_outbound_providers returns SMTP, Cloudflare Email Service, Amazon SES, and Azure Communication Services Email capabilities plus safe readiness state. It never returns secret values or provider payloads.
- Owners, admins, and agencies use paperboy_update_outbound_providers to select the organization default or tenant-owned domain overrides. Current members can read settings. Organization context always comes from the API key.
- paperboy_test_outbound_provider performs a provider connection check using operator-injected credentials. Never put SMTP passwords, Cloudflare API tokens, AWS keys, Azure connection strings, or secret references in tool arguments.
- Amazon SES connection tests return only its region, sandbox or production mode, sending-enabled flag, and normalized verified domain identities discovered through paginated ListEmailIdentities. paperboy_ingest_outbound_provider_event accepts one bounded SES SNS or EventBridge JSON object, correlates it within the key's organization, and idempotently records delivery, delay, permanent-bounce, or complaint outcomes.
- Missing or invalid credentials fail closed before a live message enters the queue. Test API keys continue to use the isolated test sink.
- SMTP_URL remains the operator-default SMTP secret. Cloudflare Email Service may use CLOUDFLARE_EMAIL_SMTP_URL or a Cloudflare SMTP_URL. Amazon SES supports AWS_SES_REGION with an IAM role, access-key pair, or explicitly enabled workload credential chain; every setting has a documented per-organization UUID-suffixed form.
- Amazon SES is a live v2 delivery and event adapter. Azure remains selectable but unavailable until its adapter lands. Neither path silently falls back to SMTP.
- SES SendEmail stores the returned SES message ID. SendBulkEmail supports up to 50 compatible entries. Both reserve recipient capacity through a shared D1 guard using 80% rate and 90% rolling-day headroom; capacity waits do not consume delivery attempts. Configuration-set tags preserve each PaperBoy UUID, while signed SNS or API-key-authenticated EventBridge ingestion verifies both the tenant message and SES message ID before mutation.
- Provider event adapters map into the stable PaperBoy delivered, deferred, bounced, and complained event names. Permanent SES bounces and complaints update the shared organization suppression list; transient bounces and delays do not.
- Settings and test timestamps are RFC 3339 UTC. Console presentation uses the signed-in user's IANA timezone.
`;

function authorizationError() {
  return {
    content: [
      {
        text: "Authorization failed. Reconnect with a valid PaperBoy API key.",
        type: "text" as const,
      },
    ],
    isError: true,
  };
}

export function createPaperBoyMcpServer(
  dependencies: PaperBoyMcpDependencies,
): McpServer {
  const now = dependencies.now ?? (() => new Date());

  async function resolveAccount() {
    const principal = await dependencies.authorize();

    if (!principal) {
      return null;
    }

    const organization = await dependencies.findOrganization(principal.orgId);

    if (!organization) {
      return null;
    }

    return { organization, principal };
  }

  const server = new McpServer(
    { name: "paperboy", version: PAPERBOY_MCP_VERSION },
    {
      instructions:
        "PaperBoy operations are bound to the organization and environment on the authenticated API key. Protocol timestamps are UTC. Never request or expose the API key in tool arguments or output.",
    },
  );
  const registerTool = server.registerTool.bind(server) as (
    name: string,
    config: { inputSchema?: StandardSchemaWithJSON; outputSchema?: StandardSchemaWithJSON },
    run: unknown,
  ) => RegisteredTool;
  server.registerTool = ((name, config, run) =>
    registerTool(
      name,
      {
        ...config,
        inputSchema: listedBriefly(config.inputSchema),
        outputSchema: listedBriefly(config.outputSchema),
      },
      run,
    )) as typeof registerTool as typeof server.registerTool;

  server.registerTool(
    PAPERBOY_MCP_TOOL_NAMES[0],
    {
      annotations: toolAnnotations,
      description: toolDefinitions[0].description,
      inputSchema: emptyInputSchema,
      outputSchema: capabilityOutputSchema,
      title: "List PaperBoy capabilities",
      _meta: { "paperboy/schemaVersion": PAPERBOY_MCP_SCHEMA_VERSION },
    },
    async () => {
      try {
        const account = await resolveAccount();

        if (!account) {
          return authorizationError();
        }

        const output = {
          generatedAt: protocolTimestamp(now()),
          protocolTimeZone: "UTC" as const,
          resources: resourceDefinitions.map((resource) => ({ ...resource })),
          schemaVersion: PAPERBOY_MCP_SCHEMA_VERSION,
          tools: toolDefinitions.map((tool) => ({ ...tool })),
          transports: ["streamable-http", "stdio"] as const,
        };

        return {
          content: [
            { text: JSON.stringify(output, null, 2), type: "text" as const },
          ],
          structuredContent: output,
        };
      } catch {
        console.error("PaperBoy MCP server operation failed.");
        return {
          content: [
            {
              text: "PaperBoy could not complete the request.",
              type: "text" as const,
            },
          ],
          isError: true,
        };
      }
    },
  );

  server.registerTool(
    PAPERBOY_MCP_TOOL_NAMES[1],
    {
      annotations: toolAnnotations,
      description: toolDefinitions[1].description,
      inputSchema: emptyInputSchema,
      outputSchema: accountContextOutputSchema,
      title: "Get PaperBoy account context",
      _meta: { "paperboy/schemaVersion": PAPERBOY_MCP_SCHEMA_VERSION },
    },
    async () => {
      try {
        const account = await resolveAccount();

        if (!account) {
          return authorizationError();
        }

        const output = {
          credential: { environment: account.principal.environment },
          observedAt: protocolTimestamp(now()),
          organization: account.organization,
          protocolTimeZone: "UTC" as const,
          schemaVersion: PAPERBOY_MCP_SCHEMA_VERSION,
        };

        return {
          content: [
            { text: JSON.stringify(output, null, 2), type: "text" as const },
          ],
          structuredContent: output,
        };
      } catch {
        console.error("PaperBoy MCP server operation failed.");
        return {
          content: [
            {
              text: "PaperBoy could not complete the request.",
              type: "text" as const,
            },
          ],
          isError: true,
        };
      }
    },
  );

  for (const [resource, text] of [
    [resourceDefinitions[0], configurationDocument],
    [resourceDefinitions[1], operatorSafetyDocument],
    [resourceDefinitions[2], DNS_OPERATOR_GUIDE],
    [resourceDefinitions[3], templateDocument],
    [resourceDefinitions[4], broadcastDocument],
    [resourceDefinitions[5], jobsDocument],
    [resourceDefinitions[6], webhookDocument],
    [resourceDefinitions[7], feedbackDocument],
    [resourceDefinitions[8], suppressionDocument],
    [resourceDefinitions[9], audienceDocument],
    [resourceDefinitions[10], rateLimitDocument],
    [resourceDefinitions[11], openTrackingDocument],
    [resourceDefinitions[12], outboundProviderDocument],
  ] as const) {
    server.registerResource(
      resource.uri,
      resource.uri,
      {
        description: resource.description,
        mimeType: "text/markdown",
        title: resource.description,
      },
      async (uri) => {
        let account: Awaited<ReturnType<typeof resolveAccount>>;
        try {
          account = await resolveAccount();
        } catch {
          throw new Error("PaperBoy could not load this resource.");
        }

        if (!account) {
          throw new Error("Authorization failed.");
        }

        return {
          contents: [
            {
              mimeType: "text/markdown",
              text,
              uri: uri.href,
            },
          ],
        };
      },
    );
  }

  registerPaperBoyAudienceTools({
    authorize: dependencies.authorize,
    now,
    server,
    services: dependencies.audiences,
  });

  registerPaperBoyEmailTools({
    authorize: dependencies.authorize,
    now,
    server,
    services: dependencies.emails,
  });

  registerPaperBoyReceivedEmailTools({
    authorize: dependencies.authorize,
    now,
    server,
    services: dependencies.receivedEmails,
  });

  registerPaperBoyOpenTrackingTools({
    authorize: dependencies.authorize,
    now,
    server,
    services: dependencies.openTracking,
  });

  registerPaperBoyOutboundProviderTools({
    authorize: dependencies.authorize,
    now,
    server,
    services: dependencies.outboundProviders,
  });

  registerPaperBoyRateLimitTools({
    authorize: dependencies.authorize,
    now,
    server,
    services: dependencies.rateLimits,
  });

  registerPaperBoyDeliveryTools({
    authorize: dependencies.authorize,
    now,
    server,
    services: dependencies.deliveries,
  });

  registerPaperBoyFeedbackTools({
    authorize: dependencies.authorize,
    server,
    services: dependencies.feedback,
  });

  registerPaperBoySuppressionTools({
    authorize: dependencies.authorize,
    now,
    server,
    services: dependencies.suppressions,
  });

  registerPaperBoyWebhookTools({
    authorize: dependencies.authorize,
    now,
    server,
    services: dependencies.webhooks,
  });

  registerPaperBoyInvitationTools({
    authorize: dependencies.authorize,
    now,
    server,
    services: dependencies.invitations,
  });

  registerPaperBoyTemplateTools({
    authorize: dependencies.authorize,
    now,
    server,
    services: dependencies.templates,
  });

  registerPaperBoyBroadcastTools({
    authorize: dependencies.authorize,
    now,
    server,
    services: dependencies.broadcasts,
  });

  registerPaperBoyDomainTools({
    authorize: dependencies.authorize,
    now,
    server,
    services: dependencies.domains,
  });

  registerPaperBoyApiKeyTools({
    authorize: dependencies.authorize,
    now,
    server,
    services: dependencies.apiKeys,
  });

  registerPaperBoySegmentTools({
    authorize: dependencies.authorize,
    now,
    server,
    services: dependencies.segments,
  });

  registerPaperBoyEventTools({
    authorize: dependencies.authorize,
    now,
    server,
    services: dependencies.events,
  });

  registerPaperBoyAutomationTools({
    authorize: dependencies.authorize,
    now,
    server,
    services: dependencies.automations,
  });

  registerPaperBoyLogTools({
    authorize: dependencies.authorize,
    now,
    server,
    services: dependencies.logs,
  });

  return server;
}
