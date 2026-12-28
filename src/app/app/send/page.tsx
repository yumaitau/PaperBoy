import { PageOrganization } from "@/components/ui/page-organization";
import type { Metadata } from "next";
import Link from "next/link";
import { sendTestEmailAction } from "./actions";
import { TemplateHtmlEditor } from "@/components/templates/template-html-editor";
import { KeepFormInput } from "@/components/ui/keep-form-input";
import { ActionButton } from "@/components/ui/submit-button";
import { can } from "@/lib/authorization";
import { firstSearchParam, safeConsoleErrorMessage } from "@/lib/console-flash";
import { listDomains } from "@/lib/domains";
import { MessageStatusError } from "@/lib/message-status-core";
import { getMessageDeliveryStatus } from "@/lib/message-statuses";
import {
  OutboundProviderConfigurationError,
  providerConfigurationErrorMessage,
} from "@/lib/outbound-provider-configuration";
import type { LiveOutboundProvider } from "@/lib/outbound-provider-core";
import {
  getOutboundProviderSettings,
  type OutboundProviderSettings,
} from "@/lib/outbound-providers";
import { readySenderDomains } from "@/lib/provider-sender-identities";
import { requireOrganization } from "@/lib/session";
import { formatDateTime } from "@/lib/time";

export const metadata: Metadata = {
  title: "Send test email · PaperBoy",
};

type SendPageProps = {
  searchParams: Promise<{
    error?: string | string[];
    queued?: string | string[];
  }>;
};

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

async function queuedMessage(input: {
  actorUserId: string;
  messageId: string | undefined;
  orgId: string;
}) {
  if (!input.messageId || !UUID_PATTERN.test(input.messageId)) return null;

  try {
    return await getMessageDeliveryStatus({
      actorUserId: input.actorUserId,
      environment: "live",
      messageId: input.messageId,
      orgId: input.orgId,
    });
  } catch (error) {
    if (error instanceof MessageStatusError) return null;
    throw error;
  }
}

const SENDER_DOMAIN_HELP: Record<LiveOutboundProvider, string> = {
  "aws-ses": "Verify the domain in Amazon SES, in the region PaperBoy uses.",
  "azure-email": "Verify the domain in Azure Communication Services.",
  "cloudflare-email":
    "The operator onboards the domain in Cloudflare Email Sending, then lists it in PaperBoy's deployment settings.",
  smtp: "Add the domain with the MCP tool paperboy_create_domain, then publish the DNS records it returns.",
};

/** Why there is nothing to send from, and the shortest way to put it right. */
function NothingToSendFrom({ settings }: { settings: OutboundProviderSettings }) {
  const provider = settings.providers.find(({ id }) => id === settings.defaultProvider);
  const label = provider?.label ?? settings.defaultProvider;
  const ready = settings.providers.filter(({ configured }) => configured);
  return (
    <div className="card">
      {provider?.configured ? (
        <>
          <h2>No domain to send from yet</h2>
          <p>
            This organisation sends through {label}, and PaperBoy found no domain
            there that it may send from. {SENDER_DOMAIN_HELP[settings.defaultProvider]}
          </p>
        </>
      ) : (
        <>
          <h2>{label} cannot send yet</h2>
          <p>
            {providerConfigurationErrorMessage(
              new OutboundProviderConfigurationError(
                provider?.state === "adapter-unavailable"
                  ? "ADAPTER_UNAVAILABLE"
                  : provider?.state === "configuration-invalid"
                    ? "CONFIGURATION_INVALID"
                    : "CREDENTIALS_MISSING",
                settings.defaultProvider,
              ),
            )}
          </p>
          {ready.length > 0 ? (
            <p>
              Ready to use now: {ready.map((other) => other.label).join(", ")}. Make
              it the organisation default to send with it.
            </p>
          ) : null}
        </>
      )}
      <p className="card-actions">
        <Link className="btn btn-primary" href="/app/organization#outbound-providers">
          Open outbound providers
        </Link>
      </p>
    </div>
  );
}

export default async function Send({ searchParams }: SendPageProps) {
  const [{ organization, session }, status] = await Promise.all([
    requireOrganization(),
    searchParams,
  ]);
  const canSend = can(organization.role, "messages.send");
  const [domains, outboundProviders, sent] = canSend
    ? await Promise.all([
        listDomains({
          actorUserId: session.user.id,
          orgId: organization.id,
        }),
        getOutboundProviderSettings({
          actorUserId: session.user.id,
          orgId: organization.id,
        }),
        queuedMessage({
          actorUserId: session.user.id,
          messageId: firstSearchParam(status.queued),
          orgId: organization.id,
        }),
      ])
    : [[], null, null];
  // A provider that cannot be asked counts as having no domains.
  const readyDomains = outboundProviders
    ? await readySenderDomains({
        defaultProvider: outboundProviders.defaultProvider,
        domains,
        orgId: organization.id,
        providerDomains: outboundProviders.domains,
      })
    : [];

  const errorMessage = safeConsoleErrorMessage(firstSearchParam(status.error));

  return (
    <section>
      <h1 className="page-title">Send a test email</h1>
      <p className="page-sub">
        Compose one live-provider check for {organization.name}. Queue and
        delivery times use <code>{session.user.timezone}</code>.
      </p>

      {errorMessage ? (
        <p className="form-error" role="alert">
          {errorMessage}
        </p>
      ) : null}
      {sent ? (
        <div className="form-success" role="status">
          <p>
            Test email <code>{sent.id}</code> entered the live queue at{" "}
            {formatDateTime(sent.createdAt, session.user.timezone)}. Current
            state: <strong>{sent.status}</strong>.
          </p>
          <p>
            <Link href="/app/logs">Open Emails</Link> for its worker outcome.
          </p>
        </div>
      ) : null}

      {!outboundProviders ? (
        <div className="card">
          <h2>Sending unavailable</h2>
          <p>
            Your role can inspect delivery records but cannot queue email.
            Owners and admins can send provider tests.
          </p>
        </div>
      ) : readyDomains.length === 0 ? (
        <NothingToSendFrom settings={outboundProviders} />
      ) : (
        <form action={sendTestEmailAction} className="card send-compose-form">
          <PageOrganization id={organization.id} />
          <KeepFormInput id="send" />
          <div className="send-envelope-grid">
            <div className="field">
              <label htmlFor="send-domain">From domain</label>
              <select defaultValue="" id="send-domain" name="fromDomain" required>
                <option disabled value="">
                  Choose a verified domain
                </option>
                {readyDomains.map((domain) => (
                  <option key={domain} value={domain}>
                    {domain} · test@{domain}
                  </option>
                ))}
              </select>
              <p className="field-help">
                Sends from <code>PaperBoy &lt;test@your-domain&gt;</code>.
              </p>
            </div>
            <div className="field">
              <label htmlFor="send-to">To</label>
              <input
                autoCapitalize="none"
                autoComplete="email"
                id="send-to"
                maxLength={320}
                name="to"
                placeholder="reader@example.com"
                required
                spellCheck={false}
                type="email"
              />
              <p className="field-help">One recipient for this provider check.</p>
            </div>
          </div>

          <div className="field">
            <label htmlFor="send-subject">Subject</label>
            <input
              defaultValue="PaperBoy test email"
              id="send-subject"
              maxLength={998}
              name="subject"
              required
              type="text"
            />
          </div>

          <TemplateHtmlEditor
            defaultValue="<p>PaperBoy test email.</p>"
            id="send-html"
          />
          <div className="field">
            <label htmlFor="send-text">Plain text</label>
            <textarea
              defaultValue="PaperBoy test email."
              id="send-text"
              maxLength={2 * 1024 * 1024}
              name="text"
              rows={6}
            />
            <p className="field-help">Include HTML, plain text, or both.</p>
          </div>

          <div className="send-submit-row">
            <p>
              This sends a real email. Follow it under{" "}
              <Link href="/app/logs">Emails</Link>.
            </p>
            <ActionButton className="btn btn-primary" waitForScripts>
              Send test email
            </ActionButton>
          </div>
        </form>
      )}
    </section>
  );
}
