import { PageOrganization } from "@/components/ui/page-organization";
import { TableScroll } from "@/components/ui/table-scroll";
import { TableTime } from "@/components/ui/table-time";
import { ConfirmForm } from "@/components/ui/confirm-form";
import { KeepFormInput } from "@/components/ui/keep-form-input";
import {
  acceptInvitationAction,
  inviteMemberAction,
  renameOrganizationAction,
  removeMemberAction,
  revokeInvitationAction,
  switchOrganizationAction,
  testOutboundProviderAction,
  updateDefaultOutboundProviderAction,
  updateOpenTrackingAction,
  changeMemberRoleAction,
  leaveOrganizationAction,
  updateRateLimitsAction,
} from "./actions";
import Link from "next/link";
import { ActionButton } from "@/components/ui/submit-button";
import { ORG_ROLES, can, isOrgRole } from "@/lib/authorization";
import { shownAs } from "@/lib/changed-fields";
import { firstSearchParam, lookupFlashMessage } from "@/lib/console-flash";
import {
  listOrganizationInvitations,
  listOrganizationMembers,
  listPendingInvitationsForUser,
  listUserOrganizations,
} from "@/lib/organizations";
import { requireOrganization } from "@/lib/session";
import { normalizeSendingDomain } from "@/lib/domain-core";
import { listDomains } from "@/lib/domains";
import { updateDomainClickTrackingAction } from "@/app/app/domains/actions";
import { getOpenTrackingSettings } from "@/lib/open-tracking";
import {
  openTrackingPublicUrl,
  parseOpenTrackingSigningKey,
} from "@/lib/open-tracking-core";
import { getOutboundProviderSettings } from "@/lib/outbound-providers";
import { getRateLimitSettings } from "@/lib/rate-limits";
import { formatDateTime } from "@/lib/time";

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

type OrganizationPageProps = {
  searchParams: Promise<{
    error?: string | string[];
    providerDomainCount?: string | string[];
    providerDomains?: string | string[];
    providerMode?: string | string[];
    providerRegion?: string | string[];
    providerSending?: string | string[];
    queued?: string | string[];
    saved?: string | string[];
  }>;
};

const errorMessages: Record<string, string> = {
  already_member: "That person is already a member.",
  cannot_remove_owner: "The organisation owner cannot be removed.",
  cannot_remove_self: "You cannot remove your own membership.",
  forbidden: "Your role does not allow that action.",
  invalid_email: "Enter a valid email address.",
  invalid_name: "Enter an organisation name of at most 120 characters.",
  invalid_role: "Choose the admin, agency, or member role.",
  invitation_requires_link:
    "Open the invitation link from your email to confirm your address before joining.",
  invalid_rate_limits:
    "Use whole-number limits, with the test limit higher than the live limit.",
  invalid_open_tracking: "Choose whether open tracking is enabled.",
  invalid_click_tracking:
    "Enter a valid click-tracking setting and optional subdomain.",
  invalid_provider_settings: "Choose a supported outbound provider.",
  invitation_not_found: "That invitation is no longer available.",
  accept_url_unavailable:
    "The invitation was saved, but PaperBoy has no public URL to put in the email.",
  invite_email:
    "The invitation was saved, but the invite email could not be queued. Check Emails.",
  sender_unavailable:
    "The invitation was saved, but no verified sending domain is ready for the invite email.",
  cannot_change_own_role: "Another owner has to change your role.",
  switched_organization:
    "You had switched to another organisation, so nothing was changed. This page is about the one you are in now.",
  owner_cannot_leave:
    "An owner cannot leave. Make somebody else an owner first, who can then change your role.",
  membership_required: "That organisation membership is no longer available.",
  open_tracking_configuration:
    "The operator must configure the public URL and dedicated open-tracking signing key before tracking can be enabled.",
  provider_adapter_unavailable:
    "That provider is selectable, but this PaperBoy build does not include its delivery adapter yet.",
  provider_configuration_invalid:
    "The operator must correct that provider's secret-store configuration.",
  provider_connection_failed:
    "The provider did not accept the connection test.",
  provider_credentials_missing:
    "The operator must add that provider's credentials to the PaperBoy secret store.",
  provider_domain_not_found:
    "That sending domain is no longer available in this organisation.",
  rate_limit_configuration:
    "The operator must correct the configured live and test rate-limit defaults.",
  unexpected: "That organisation change could not be completed. Try again.",
};

const successMessages: Record<string, string> = {
  accepted: "Invitation accepted. The new organisation is active.",
  invitation: "Invitation emailed. It appears under Emails and on the overview.",
  "invitation-withdrawn": "Invitation withdrawn. Its link no longer works.",
  left: "You have left that organisation.",
  removed: "Member removed.",
  role: "Role changed.",
  renamed: "Organisation renamed.",
  "rate-limits": "Organisation rate limits saved.",
  "rate-limits-unchanged": "You had not changed the rate limits, so nothing was saved.",
  "open-tracking": "Organisation open-tracking setting saved.",
  "click-tracking": "Domain click-tracking setting saved.",
  "click-tracking-unchanged": "You had not changed that domain's click tracking, so nothing was saved.",
  "outbound-provider": "Organisation default outbound provider saved.",
  "domain-provider": "Domain outbound-provider override saved.",
  "provider-tested": "Provider connection test passed.",
};

export default async function OrganizationPage({
  searchParams,
}: OrganizationPageProps) {
  const [{ organization, session }, status] = await Promise.all([
    requireOrganization(),
    searchParams,
  ]);
  const canReadMembers = can(organization.role, "members.read");
  const [
    organizations,
    members,
    invitations,
    pendingInvitations,
    rateLimits,
    openTracking,
    outboundProviders,
    sendingDomains,
  ] = await Promise.all([
      listUserOrganizations(session.user.id),
      canReadMembers
        ? listOrganizationMembers(organization.id)
        : Promise.resolve([]),
      canReadMembers
        ? listOrganizationInvitations(organization.id)
        : Promise.resolve([]),
      // Until the address is confirmed, anybody could have signed up with it. The
      // email has the link that confirms it.
      session.user.emailVerified ? listPendingInvitationsForUser(session.user.email) : [],
      getRateLimitSettings({
        actorUserId: session.user.id,
        orgId: organization.id,
      }),
      getOpenTrackingSettings({
        actorUserId: session.user.id,
        orgId: organization.id,
      }),
      getOutboundProviderSettings({
        actorUserId: session.user.id,
        orgId: organization.id,
      }),
      listDomains({ actorUserId: session.user.id, orgId: organization.id }),
    ]);
  const canVerifyDomains = can(organization.role, "domains.verify");
  const canInvite = can(organization.role, "members.invite");
  const canRename = can(organization.role, "organizations.rename");
  const canRemove = can(organization.role, "members.remove");
  const canManageRateLimits = can(organization.role, "rateLimits.manage");
  const canManageOpenTracking = can(
    organization.role,
    "openTracking.manage",
  );
  const canManageOutboundProviders = can(
    organization.role,
    "outboundProviders.manage",
  );
  const errorKey = firstSearchParam(status.error);
  const savedKey = firstSearchParam(status.saved);
  const providerMode = firstSearchParam(status.providerMode);
  const providerRegion = firstSearchParam(status.providerRegion);
  const providerSending = firstSearchParam(status.providerSending);
  const providerDomainCount = firstSearchParam(status.providerDomainCount);
  const providerDomains = firstSearchParam(status.providerDomains);
  const queued = firstSearchParam(status.queued);
  const errorMessage = errorKey
    ? (lookupFlashMessage(errorMessages, errorKey) ??
      "We could not complete that organisation action. Try again.")
    : null;
  const testedSesMode =
    savedKey === "provider-tested" &&
    (providerMode === "sandbox" || providerMode === "production") &&
    (providerSending === "true" || providerSending === "false") &&
    typeof providerRegion === "string" &&
    providerRegion.length <= 32 &&
    /^[a-z]{2}(?:-[a-z0-9]+)+-[0-9]$/.test(providerRegion)
      ? providerMode
      : null;
  const testedSesDomainCount =
    testedSesMode &&
    typeof providerDomainCount === "string" &&
    /^\d{1,6}$/.test(providerDomainCount)
      ? Number(providerDomainCount)
      : null;
  const testedSesDomains =
    testedSesDomainCount !== null &&
    typeof providerDomains === "string" &&
    providerDomains.length <= 6_000
      ? providerDomains
          .split(",", 20)
          .map(normalizeSendingDomain)
          .filter((domain): domain is string => Boolean(domain))
      : [];
  const testedSesDomainSummary =
    testedSesDomainCount === null
      ? ""
      : testedSesDomainCount === 0
        ? " No verified sending domains were found."
        : testedSesDomains.length === 0
          ? ` Verified domains (${testedSesDomainCount}).`
          : ` Verified domains (${testedSesDomainCount}): ${testedSesDomains.join(", ")}${
              testedSesDomainCount > testedSesDomains.length ? ", …" : ""
            }.`;
  const successMessage = testedSesMode
    ? `Amazon SES connection passed in ${providerRegion}: ${testedSesMode} access, sending ${
        providerSending === "true" ? "enabled" : "disabled"
      }.${testedSesDomainSummary}`
    : lookupFlashMessage(successMessages, savedKey);
  let openTrackingOrigin: string | null = null;
  try {
    parseOpenTrackingSigningKey();
    openTrackingOrigin = openTrackingPublicUrl().origin;
  } catch {
    openTrackingOrigin = null;
  }
  const now = new Date();
  const queuedInviteId =
    typeof queued === "string" && UUID_PATTERN.test(queued) ? queued : null;

  return (
    <section className="dashboard-wide">
      <h1 className="page-title">Organisation</h1>
      <p className="page-sub">
        Membership and permissions for {organization.name}.
      </p>

      {successMessage ? (
        <p className="form-success" role="status">
          {successMessage}
        </p>
      ) : null}
      {errorMessage ? (
        <p className="form-error" role="alert">
          {errorMessage}
        </p>
      ) : null}

      {pendingInvitations.length > 0 ? (
        <div className="card invitation-card">
          <h2>Invitations for you</h2>
          {pendingInvitations.map((invitation) => (
            <div className="invitation-row" key={invitation.id}>
              <p>
                <strong>{invitation.orgName}</strong>
                <br />
                Role: {invitation.role}
              </p>
              <form action={acceptInvitationAction}>
                <input
                  name="invitationId"
                  type="hidden"
                  value={invitation.id}
                />
                <ActionButton className="btn btn-primary">
                  Accept invitation
                </ActionButton>
              </form>
            </div>
          ))}
        </div>
      ) : null}

      <div className="card organization-summary">
        <h2>Active organisation</h2>
        <div className="organization-heading">
          <div>
            <p className="organization-name">{organization.name}</p>
            <span className="pill pill-accent">{organization.role}</span>
          </div>
          {organizations.length > 1 ? (
            <form action={switchOrganizationAction} className="organization-switcher">
              <label htmlFor="orgId">Switch organisation</label>
              <div className="inline-form">
                <select defaultValue={organization.id} id="orgId" name="orgId">
                  {organizations.map((item) => (
                    <option key={item.id} value={item.id}>
                      {item.name} · {item.role}
                    </option>
                  ))}
                </select>
                <ActionButton className="btn">
                  Switch
                </ActionButton>
              </div>
            </form>
          ) : null}
        </div>
        {organization.role !== "owner" ? (
          <ConfirmForm
            action={leaveOrganizationAction}
            message={`Leave ${organization.name}? You lose access, and the API keys you created stop working. To come back you need a new invitation.`}
          >
            <input name="orgId" type="hidden" value={organization.id} />
            <ActionButton className="btn btn-danger btn-compact">
              Leave organisation
            </ActionButton>
          </ConfirmForm>
        ) : null}
        {canRename ? (
          <form action={renameOrganizationAction} className="rate-limit-form">
            <PageOrganization id={organization.id} />
            <div className="field">
              <label htmlFor="organization-name">Organisation name</label>
              <input
                defaultValue={organization.name}
                id="organization-name"
                maxLength={120}
                name="name"
                required
              />
            </div>
            <ActionButton className="btn btn-primary">
              Save organisation name
            </ActionButton>
          </form>
        ) : null}
      </div>

      <div className="card">
        <h2>Send rate limits</h2>
        <p>
          All API keys in this organisation share one fixed UTC-minute window
          per environment. Test keys use the higher test cap. Updated {formatDateTime(
            rateLimits.updatedAt,
            session.user.timezone,
          )}.
        </p>
        <div className="rate-limit-summary">
          <div>
            <span>Live</span>
            <strong>{rateLimits.liveLimitPerMinute}/min</strong>
            <small>Default {rateLimits.defaultLiveLimitPerMinute}/min</small>
          </div>
          <div>
            <span>Test</span>
            <strong>{rateLimits.testLimitPerMinute}/min</strong>
            <small>Default {rateLimits.defaultTestLimitPerMinute}/min</small>
          </div>
        </div>
        {canManageRateLimits ? (
          <form action={updateRateLimitsAction} className="rate-limit-form">
            <PageOrganization id={organization.id} />
            <input name={shownAs("liveLimitPerMinute")} type="hidden" value={rateLimits.liveOverridePerMinute ?? ""} />
            <input name={shownAs("testLimitPerMinute")} type="hidden" value={rateLimits.testOverridePerMinute ?? ""} />
            <div className="field">
              <label htmlFor="liveLimitPerMinute">Live override per minute</label>
              <input
                defaultValue={rateLimits.liveOverridePerMinute ?? ""}
                id="liveLimitPerMinute"
                max={1000000}
                min={1}
                name="liveLimitPerMinute"
                placeholder={String(rateLimits.defaultLiveLimitPerMinute)}
                type="number"
              />
              <p className="field-help">Leave blank to use the operator default.</p>
            </div>
            <div className="field">
              <label htmlFor="testLimitPerMinute">Test override per minute</label>
              <input
                defaultValue={rateLimits.testOverridePerMinute ?? ""}
                id="testLimitPerMinute"
                max={1000000}
                min={1}
                name="testLimitPerMinute"
                placeholder={String(rateLimits.defaultTestLimitPerMinute)}
                type="number"
              />
              <p className="field-help">Must remain higher than the effective live cap.</p>
            </div>
            <ActionButton className="btn btn-primary">
              Save rate limits
            </ActionButton>
          </form>
        ) : (
          <p>Owners and admins manage rate limits.</p>
        )}
      </div>

      <div className="card" id="outbound-providers">
        <h2>Outbound providers</h2>
        <p>
          Every live message snapshots one provider before entering the queue.
          The organisation default is <strong>{outboundProviders.providers.find(
            (provider) => provider.id === outboundProviders.defaultProvider,
          )?.label ?? outboundProviders.defaultProvider}</strong>. Changing it
          never reroutes existing messages. Updated {formatDateTime(
            outboundProviders.updatedAt,
            session.user.timezone,
          )}.
        </p>
        <p>
          Credentials stay in the operator secret store. PaperBoy never accepts
          or returns them through the console, REST API, or MCP. Cloudflare Email
          Service sends through its Workers binding, or its authenticated SMTP
          endpoint outside Workers.
          Amazon SES supports per-organisation IAM roles or access keys and reports
          its regional sandbox or production mode when tested.
        </p>

        {canManageOutboundProviders ? (
          <form
            action={updateDefaultOutboundProviderAction}
            className="rate-limit-form"
          >
              <PageOrganization id={organization.id} />
            <div className="field">
              <label htmlFor="default-outbound-provider">
                Organisation default
              </label>
              <select
                defaultValue={outboundProviders.defaultProvider}
                id="default-outbound-provider"
                name="provider"
              >
                {outboundProviders.providers.map((provider) => (
                  <option key={provider.id} value={provider.id}>
                    {provider.label}
                  </option>
                ))}
              </select>
            </div>
            <ActionButton className="btn btn-primary">
              Save default provider
            </ActionButton>
          </form>
        ) : (
          <p>Owners and admins manage outbound providers.</p>
        )}

        <TableScroll label="Outbound providers">
          <table className="table">
            <thead>
              <tr>
                <th scope="col">Provider</th>
                <th scope="col">Readiness</th>
                <th scope="col">Capabilities</th>
                {canManageOutboundProviders ? <th scope="col">Connection</th> : null}
              </tr>
            </thead>
            <tbody>
              {outboundProviders.providers.map((provider) => (
                <tr key={provider.id}>
                  <td>{provider.label}</td>
                  <td>
                    <span
                      className={`pill ${
                        provider.configured ? "pill-accent" : "pill-muted"
                      }`}
                    >
                      {provider.configured
                        ? provider.credentialScope === "organization"
                          ? "Organisation secret ready"
                          : "Operator default ready"
                        : provider.state === "adapter-unavailable"
                          ? "Adapter pending"
                          : provider.state === "configuration-invalid"
                            ? "Configuration invalid"
                            : "Credentials missing"}
                    </span>
                  </td>
                  <td>
                    {[
                      provider.capabilities.batch ? "batch" : "single",
                      provider.capabilities.events ? "events" : null,
                      provider.capabilities.scheduling ? "scheduling" : null,
                    ]
                      .filter(Boolean)
                      .join(", ")}
                  </td>
                  {canManageOutboundProviders ? (
                    <td>
                      <form action={testOutboundProviderAction}>
                        <input name="provider" type="hidden" value={provider.id} />
                        <ActionButton className="btn btn-compact">
                          Test provider
                        </ActionButton>
                      </form>
                    </td>
                  ) : null}
                </tr>
              ))}
            </tbody>
          </table>
        </TableScroll>

        <p className="field-help">
          Sender-domain onboarding, DNS, SPF, and DKIM stay in the selected
          provider. PaperBoy only reports identities returned by provider tests.
        </p>
      </div>

      <div className="card">
        <h2>Open tracking</h2>
        <p>
          Privacy-first and off by default. When enabled, PaperBoy adds one
          signed first-party pixel to HTML messages and records at most one
          opened event. Security scanners and mail proxies can trigger it, so
          an event does not prove a person read the message. Updated {formatDateTime(
            openTracking.updatedAt,
            session.user.timezone,
          )}.
        </p>
        <p>
          Current setting: <strong>{openTracking.enabled ? "On" : "Off"}</strong>
        </p>
        <p>
          Operator configuration:{" "}
          <strong>{openTrackingOrigin ? "Ready" : "Unavailable"}</strong>
          {openTrackingOrigin ? ` for ${openTrackingOrigin}` : "."}
        </p>
        {canManageOpenTracking ? (
          <form action={updateOpenTrackingAction} className="rate-limit-form">
            <PageOrganization id={organization.id} />
            <label className="confirmation-control" htmlFor="openTrackingEnabled">
              <input
                defaultChecked={openTracking.enabled}
                disabled={!openTrackingOrigin && !openTracking.enabled}
                id="openTrackingEnabled"
                name="enabled"
                type="checkbox"
              />{" "}
              Add the PaperBoy open pixel to future HTML messages
            </label>
            <p className="field-help">
              Plain-text messages are never tracked. Existing queued messages
              keep the setting captured when they were created.
            </p>
            <button
              className="btn btn-primary"
              disabled={!openTrackingOrigin && !openTracking.enabled}
              type="submit"
            >
              Save open tracking
            </button>
            {!openTrackingOrigin ? (
              <p className="field-help">
                Public URL and signing key are managed as deployment secrets.
              </p>
            ) : null}
          </form>
        ) : (
          <p>Owners and admins manage open tracking.</p>
        )}
      </div>

      <div className="card">
        <h2>Click tracking</h2>
        <p>
          Privacy-first and off by default. When enabled on a sending domain,
          PaperBoy rewrites http(s) links in future HTML messages through a
          signed first-party redirect and records at most one clicked event
          per message. Plain-text messages are never rewritten.
        </p>
        {sendingDomains.length === 0 ? (
          <p>
            Click tracking needs a domain whose DNS PaperBoy checks. Add one with
            the MCP tool <code>paperboy_create_domain</code>.
          </p>
        ) : (
          <TableScroll label="Click tracking by domain">
            <table className="table">
              <thead>
                <tr>
                  <th scope="col">Domain</th>
                  <th scope="col">Status</th>
                  <th scope="col">Click tracking</th>
                  {canVerifyDomains ? <th scope="col">Action</th> : null}
                </tr>
              </thead>
              <tbody>
                {sendingDomains.map((domain) => (
                  <tr key={domain.id}>
                    <td>{domain.name}</td>
                    <td>
                      <span className="pill pill-muted">{domain.status}</span>
                    </td>
                    <td>
                      {domain.clickTrackingEnabled
                        ? `On${domain.clickTrackingSubdomain ? ` · ${domain.clickTrackingSubdomain}` : ""}`
                        : "Off"}
                    </td>
                    {canVerifyDomains ? (
                      <td>
                        <form
                          action={updateDomainClickTrackingAction}
                          className="inline-form"
                        >
                          <input
                            name="domainId"
                            type="hidden"
                            value={domain.id}
                          />
                          <input name={shownAs("enabled")} type="hidden" value={domain.clickTrackingEnabled ? "on" : ""} />
                          <input name={shownAs("trackingSubdomain")} type="hidden" value={domain.clickTrackingSubdomain ?? ""} />
                          <label
                            className="confirmation-control"
                            htmlFor={`click-${domain.id}`}
                          >
                            <input
                              defaultChecked={domain.clickTrackingEnabled}
                              disabled={!openTrackingOrigin && !domain.clickTrackingEnabled}
                              id={`click-${domain.id}`}
                              name="enabled"
                              type="checkbox"
                            />{" "}
                            Track clicks
                          </label>
                          <input
                            aria-label={`Tracking subdomain for ${domain.name}`}
                            defaultValue={domain.clickTrackingSubdomain ?? ""}
                            maxLength={253}
                            name="trackingSubdomain"
                            placeholder="click.example.com (optional)"
                            type="text"
                          />
                          <button
                            className="btn btn-compact"
                            disabled={!openTrackingOrigin && !domain.clickTrackingEnabled}
                            type="submit"
                          >
                            Save
                          </button>
                        </form>
                      </td>
                    ) : null}
                  </tr>
                ))}
              </tbody>
            </table>
          </TableScroll>
        )}
        {canVerifyDomains && sendingDomains.length > 0 ? (
          <p className="field-help">
            A tracking subdomain carries every tracked link from the next email
            on. Make sure that it reaches PaperBoy before you save it: links in
            mail already sent cannot be repaired.
          </p>
        ) : null}
        {!openTrackingOrigin ? (
          <p className="field-help">
            Public URL and signing key are managed as deployment secrets.
          </p>
        ) : null}
        {!canVerifyDomains ? (
          <p>Owners and admins manage click tracking.</p>
        ) : null}
      </div>

      {canReadMembers ? (
        <>
          <div className="card">
            <h2>Members</h2>
            <TableScroll label="Members">
              <table className="table">
                <thead>
                  <tr>
                    <th scope="col">Name</th>
                    <th scope="col">Email</th>
                    <th scope="col">Role</th>
                    <th scope="col">Joined</th>
                    {canRemove ? <th scope="col">Action</th> : null}
                  </tr>
                </thead>
                <tbody>
                  {members.map((member) => {
                    const role = isOrgRole(member.role) ? member.role : "member";
                    const removable =
                      canRemove &&
                      role !== "owner" &&
                      member.userId !== session.user.id;

                    return (
                      <tr key={member.id}>
                        <td>{member.name}</td>
                        <td>{member.email}</td>
                        <td>
                          {canRemove && member.userId !== session.user.id ? (
                            <ConfirmForm
                              action={changeMemberRoleAction}
                              className="inline-form"
                              message={`Change what ${member.name} may do in ${organization.name}? It applies at once, also to the API keys they created. An owner can do everything, including changing your role.`}
                            >
                              <input name="membershipId" type="hidden" value={member.id} />
                              <select
                                aria-label={`Role of ${member.name}`}
                                defaultValue={role}
                                name="role"
                              >
                                {ORG_ROLES.map((value) => (
                                  <option key={value} value={value}>
                                    {value}
                                  </option>
                                ))}
                              </select>
                              <ActionButton
                                aria-label={`Change the role of ${member.name}`}
                                className="btn btn-compact"
                              >
                                Change
                              </ActionButton>
                            </ConfirmForm>
                          ) : (
                            <span className="pill pill-muted">{role}</span>
                          )}
                        </td>
                        <td>
                          <TableTime timeZone={session.user.timezone} value={member.createdAt} />
                        </td>
                        {canRemove ? (
                          <td>
                            {removable ? (
                              <ConfirmForm
                                action={removeMemberAction}
                                message={`Remove ${member.name} from ${organization.name}? They lose access, the API keys they created are revoked, and invitations they sent that are still open are withdrawn. Broadcasts they planned wait until somebody takes them over.`}
                              >
                                <input
                                  name="membershipId"
                                  type="hidden"
                                  value={member.id}
                                />
                                <ActionButton
                                  aria-label={`Remove ${member.name}`}
                                  className="btn btn-danger btn-compact"
                                >
                                  Remove
                                </ActionButton>
                              </ConfirmForm>
                            ) : (
                              "—"
                            )}
                          </td>
                        ) : null}
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </TableScroll>
          </div>

          <div className="card">
            <h2>Invite by email</h2>
            {canInvite ? (
              <>
                <p>
                  PaperBoy queues a live invite email from a verified sender
                  identity. Open it under{" "}
                  <Link href="/app/logs">Emails</Link> like any other send. The
                  recipient signs in with this address and accepts it here.
                </p>
                {queuedInviteId ? (
                  <p className="form-success" role="status">
                    Invite email {queuedInviteId} is under{" "}
                    <Link href="/app/logs">Emails</Link>.
                  </p>
                ) : null}
                <form action={inviteMemberAction} className="invite-form">
                  <PageOrganization id={organization.id} />
                  <KeepFormInput id="invite" />
                  <div className="field">
                    <label htmlFor="invite-email">Email</label>
                    <input
                      autoComplete="email"
                      id="invite-email"
                      maxLength={320}
                      name="email"
                      required
                      type="email"
                    />
                  </div>
                  <div className="field">
                    <label htmlFor="invite-role">Role</label>
                    <select defaultValue="member" id="invite-role" name="role">
                      <option value="member">Member</option>
                      <option value="agency">Agency</option>
                      <option value="admin">Admin</option>
                    </select>
                  </div>
                  <ActionButton waitForScripts className="btn btn-primary">
                    Send invitation
                  </ActionButton>
                </form>
              </>
            ) : (
              <p>Owners and admins manage invitations.</p>
            )}

            {invitations.length > 0 ? (
              <div className="pending-invitations">
                <h3>Pending</h3>
                <ul>
                  {invitations.map((invitation) => (
                    <li key={invitation.id}>
                      <span>{invitation.email}</span>
                      <span>
                        {invitation.role} ·{" "}
                        {invitation.expiresAt <= now
                          ? "expired, invite them again to send a new link"
                          : `expires ${formatDateTime(invitation.expiresAt, session.user.timezone)}`}
                      </span>
                      {canInvite ? (
                        <ConfirmForm
                          action={revokeInvitationAction}
                          message={`Withdraw the invitation to ${invitation.email}? The link they were sent stops working.`}
                        >
                          <input
                            name="invitationId"
                            type="hidden"
                            value={invitation.id}
                          />
                          <ActionButton
                            aria-label={`Withdraw the invitation to ${invitation.email}`}
                            className="btn btn-danger btn-compact"
                          >
                            Withdraw
                          </ActionButton>
                        </ConfirmForm>
                      ) : null}
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
          </div>
        </>
      ) : null}
    </section>
  );
}
