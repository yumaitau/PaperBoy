import { PageOrganization } from "@/components/ui/page-organization";
import {
  cancelBroadcastAction,
  createBroadcastAction,
  deleteBroadcastAction,
  pauseBroadcastAction,
  refreshBroadcastAudienceAction,
  resumeBroadcastAction,
  resendBroadcastEmailsAction,
  takeOverBroadcastAction,
} from "./actions";
import Link from "next/link";
import { DeliveryChoice } from "@/components/broadcasts/delivery-choice";
import { ConfirmForm } from "@/components/ui/confirm-form";
import { AttemptKey, KeepFormInput } from "@/components/ui/keep-form-input";
import { ActionButton } from "@/components/ui/submit-button";
import { can } from "@/lib/authorization";
import { firstSearchParam, lookupFlashMessage } from "@/lib/console-flash";
import { listSendableAudiences } from "@/lib/audiences";
import {
  broadcastsWithoutSender,
  countWaitingBroadcastEmails,
  listBroadcasts,
  plannedAudienceChanges,
  type AudienceChanges,
} from "@/lib/broadcasts";
import { listDomains } from "@/lib/domains";
import { getOutboundProviderSettings } from "@/lib/outbound-providers";
import { readySenderDomains } from "@/lib/provider-sender-identities";
import { requireOrganization } from "@/lib/session";
import { listTemplateSummaries } from "@/lib/templates";
import { formatDateTime } from "@/lib/time";
import {
  BROADCAST_HOLD_MESSAGES,
  BROADCAST_STATUSES,
  shownBroadcastStatus,
  type BroadcastStatus,
} from "@/lib/broadcast-core";
import { failedBroadcastEmails, type FailedBroadcastEmails } from "@/lib/broadcast-resend";

type BroadcastsPageProps = {
  searchParams: Promise<{
    error?: string | string[];
    status?: string | string[];
    success?: string | string[];
  }>;
};

const errorMessages: Record<string, string> = {
  "already-created":
    "You have sent this form before, and its broadcast was created then. Look at it below. Nothing was created or changed now. For another one, open Broadcasts in the menu and start again.",
  "audience-empty": "Choose an audience with at least one active subscribed contact.",
  "audience-not-found": "That audience is no longer available.",
  "changed-elsewhere": "Somebody else has changed that broadcast. Look at it as it is now, then try again.",
  "confirm-delete": "Tick the confirmation box to delete a broadcast.",
  "consent-required": "Confirm recipient consent and sender identification before sending.",
  forbidden: "Your role does not allow that broadcast operation.",
  "invalid-schedule": "Choose one unambiguous future date and time.",
  "invalid-transition": "That broadcast can no longer make this state change.",
  "now-or-later": "You gave a time but chose Send now. Choose Schedule, or clear the time.",
  "not-found": "That broadcast is no longer available.",
  "sender-not-ready":
    "The sender's domain or the email provider is not ready to send. Check both under Settings.",
  "template-not-found": "That template is no longer available.",
  "template-variables":
    "That template has a variable that broadcasts cannot fill in, so it would be blank for everybody. They have name, email, contact.name, contact.email, and unsubscribe_url.",
  "template-not-published": "Publish the template before using it in a broadcast.",
  "unsubscribe-unavailable": "Public unsubscribe signing is not configured.",
  unexpected: "That broadcast action could not be completed. Try again.",
  validation: "Check the broadcast name, sender, audience, template, and schedule.",
};

const successMessages: Record<string, string> = {
  audience: "The broadcast now goes to everybody who is in its audience.",
  cancel: "Broadcast cancelled. Nobody else will get it.",
  created: "Broadcast created and queued.",
  found: "This had been created the first time you sent it. Nothing was created or changed now, so look below whether it is as you want it.",
  delete: "Broadcast deleted. What was delivered stays under Emails.",
  pause: "Broadcast paused after its current recipient.",
  resume: "Broadcast resumed.",
  scheduled: "Broadcast scheduled.",
  "none-to-send-again": "No failed emails were left to send again.",
  "sent-again": "The failed emails are back in the queue and go out over the next minutes.",
  "taken-over": "The broadcast is under your account now and will go out.",
  updated: "Scheduled broadcast updated.",
};

const newAttempt = () => crypto.randomUUID();

const people = (count: number) => `${count} ${count === 1 ? "person" : "people"}`;

function audienceChangeText({ joined, removed }: AudienceChanges): string {
  return [
    ...(joined > 0
      ? [`${people(joined)} joined the audience after this was planned and will not get it.`]
      : []),
    ...(removed > 0
      ? [`${people(removed)} ${removed === 1 ? "was" : "were"} removed from the audience since and will still get it.`]
      : []),
  ].join(" ");
}

const emails = (count: number) => `${count} ${count === 1 ? "email" : "emails"}`;

export default async function BroadcastsPage({
  searchParams,
}: BroadcastsPageProps) {
  const [{ organization, session }, status] = await Promise.all([
    requireOrganization(),
    searchParams,
  ]);
  const canRead = can(organization.role, "broadcasts.read");
  const canCreate = can(organization.role, "broadcasts.create");
  const canControl = can(organization.role, "broadcasts.control");
  const canDelete = can(organization.role, "broadcasts.delete");
  const [records, unsentEmails, audienceChanges, withoutSender, failedEmails, audiences, templates, domains, outboundProviders] = await Promise.all([
    canRead
      ? listBroadcasts({
          actorUserId: session.user.id,
          orgId: organization.id,
        })
      : [],
    canRead ? countWaitingBroadcastEmails({ orgId: organization.id }) : new Map<string, number>(),
    canRead
      ? plannedAudienceChanges({ orgId: organization.id })
      : new Map<string, AudienceChanges>(),
    canRead ? broadcastsWithoutSender({ orgId: organization.id }) : new Set<string>(),
    canRead
      ? failedBroadcastEmails({ orgId: organization.id })
      : new Map<string, FailedBroadcastEmails>(),
    canCreate
      ? listSendableAudiences({
          actorUserId: session.user.id,
          orgId: organization.id,
        })
      : [],
    canCreate
      ? listTemplateSummaries({
          actorUserId: session.user.id,
          orgId: organization.id,
        })
      : [],
    canCreate
      ? listDomains({
          actorUserId: session.user.id,
          orgId: organization.id,
        })
      : [],
    canCreate
      ? getOutboundProviderSettings({
          actorUserId: session.user.id,
          orgId: organization.id,
        })
      : null,
  ]);
  const publishedTemplates = templates.filter((template) => template.status === "published");
  let readyDomains: string[] = [];
  if (outboundProviders) {
    try {
      readyDomains = await readySenderDomains({
        defaultProvider: outboundProviders.defaultProvider,
        domains,
        orgId: organization.id,
        providerDomains: outboundProviders.domains,
      });
    } catch {
      readyDomains = [];
    }
  }
  const rawStatus = firstSearchParam(status.status);
  const selectedStatus = BROADCAST_STATUSES.includes(rawStatus as BroadcastStatus)
    ? (rawStatus as BroadcastStatus)
    : "all";
  const visibleRecords = selectedStatus === "all"
    ? records
    : records.filter((record) => shownBroadcastStatus(record) === selectedStatus);

  const errorKey = firstSearchParam(status.error);
  const successKey = firstSearchParam(status.success);
  const errorMessage = errorKey
    ? (lookupFlashMessage(errorMessages, errorKey) ?? "Broadcast operation failed.")
    : null;
  const successMessage = successKey
    ? (lookupFlashMessage(successMessages, successKey) ?? "Broadcast updated.")
    : null;

  return (
    <section className="dashboard-wide">
      <h1 className="page-title">Broadcasts</h1>
      <p className="page-sub">
        Send now or schedule from console, REST, or MCP. A broadcast goes to the people who
        are in its audience when you create it.
        Progress times use <code>{session.user.timezone}</code>.
      </p>

      {errorMessage ? (
        <p className="form-error" role="alert">
          {errorMessage}
        </p>
      ) : null}
      {successMessage ? (
        <p className="form-success" role="status">
          {successMessage}
        </p>
      ) : null}

      <div className="card">
        <h2>Create broadcast</h2>
        {!canCreate ? (
          <p>Owners and admins create broadcasts.</p>
        ) : audiences.length === 0 || publishedTemplates.length === 0 || readyDomains.length === 0 ? (
          <p>
            Create an audience and publish a template first. Sender identities come from
            the configured email provider; PaperBoy does not onboard domains here.
          </p>
        ) : (
          <form action={createBroadcastAction} className="template-form">
            <PageOrganization id={organization.id} />
            <KeepFormInput id="broadcast" />
            <AttemptKey value={newAttempt()} />
            <div className="field">
              <label htmlFor="broadcast-name">Broadcast name</label>
              <input id="broadcast-name" maxLength={120} name="name" required />
            </div>
            <div className="send-envelope-grid">
              <div className="field">
                <label htmlFor="broadcast-audience">Audience</label>
                <select defaultValue="" id="broadcast-audience" name="audienceId" required>
                  <option disabled value="">
                    Choose an audience
                  </option>
                  {audiences.map((audience) => (
                    <option key={audience.id} value={audience.id}>
                      {audience.name} · {audience.recipientCount} {audience.recipientCount === 1 ? "recipient" : "recipients"}
                    </option>
                  ))}
                </select>
              </div>
              <div className="field">
                <label htmlFor="broadcast-template">Template</label>
                <select defaultValue="" id="broadcast-template" name="templateId" required>
                  <option disabled value="">
                    Choose a template
                  </option>
                  {publishedTemplates.map((template) => (
                    <option key={template.id} value={template.id}>
                      {template.name}
                    </option>
                  ))}
                </select>
              </div>
            </div>
            <div className="field">
              <label htmlFor="broadcast-from">From address</label>
              <input
                autoCapitalize="none"
                id="broadcast-from"
                list="broadcast-sender-identities"
                maxLength={320}
                name="from"
                placeholder={`Daily News <news@${readyDomains[0] ?? "example.com"}>`}
                required
                spellCheck={false}
                type="text"
              />
              <datalist id="broadcast-sender-identities">
                {readyDomains.map((domain) => (
                  <option key={domain} value={`news@${domain}`} />
                ))}
              </datalist>
              <p className="field-help">
                An address, or a name and address such as{" "}
                <code>Daily News &lt;news@example.com&gt;</code>. The domain must
                be a verified sender identity in the active provider.
              </p>
            </div>
            <DeliveryChoice timezone={session.user.timezone} />
            <label className="confirmation-control">
              <input name="consentConfirmed" required type="checkbox" value="yes" />{" "}
              Recipients consented, and template identifies sender with current contact details.
            </label>
            <p className="field-help">
              PaperBoy adds a public signed unsubscribe link and suppresses opted-out recipients.
            </p>
            <ActionButton className="btn btn-primary" waitForScripts>
              Send or schedule broadcast
            </ActionButton>
          </form>
        )}
      </div>

      {canRead && records.length > 0 ? (
        <form className="broadcast-filter" method="get">
          <div className="field">
            <label htmlFor="broadcast-status-filter">Filter by status</label>
            <select
              defaultValue={selectedStatus}
              id="broadcast-status-filter"
              name="status"
            >
              <option value="all">All statuses</option>
              {BROADCAST_STATUSES.map((broadcastStatus) => (
                <option key={broadcastStatus} value={broadcastStatus}>
                  {broadcastStatus.charAt(0).toUpperCase() + broadcastStatus.slice(1)}
                </option>
              ))}
            </select>
          </div>
          <button className="btn btn-compact" type="submit">Apply filter</button>
        </form>
      ) : null}

      {!canRead ? (
        <p className="empty-state">Your role cannot read broadcasts.</p>
      ) : records.length === 0 ? (
        <p className="empty-state">
          No broadcasts yet. Create one above, use <code>POST /api/v1/broadcasts</code>,
          or use the MCP broadcast tool.
        </p>
      ) : visibleRecords.length === 0 ? (
        <p className="empty-state">
          No {selectedStatus} broadcasts. <Link href="/app/broadcasts">Clear filter</Link>.
        </p>
      ) : (
        <div className="broadcast-list">
          {visibleRecords.map((record) => {
            const complete =
              record.progress.queued +
              record.progress.suppressed +
              record.progress.failed +
              record.progress.cancelled;
            const percentage = Math.round(
              (complete / Math.max(record.progress.total, 1)) * 100,
            );

            const shown = shownBroadcastStatus(record);
            const waiting = shown !== record.status;
            const unsent = unsentEmails.get(record.id) ?? 0;
            const failures = failedEmails.get(record.id);
            const changes = shown === "scheduled" ? audienceChanges.get(record.id) : undefined;

            return (
              <article className="card broadcast-card" key={record.id}>
                <div className="broadcast-heading">
                  <div>
                    <h2>{record.name}</h2>
                    <p>
                      {record.templateName} · {record.environment}
                    </p>
                  </div>
                  <span
                    className={`pill ${shown === "completed" ? "pill-accent" : "pill-muted"}`}
                  >
                    {shown}
                  </span>
                </div>

                {shown === "scheduled" ? null : (
                  <div
                    aria-label={`${complete} of ${record.progress.total} recipients complete`}
                    aria-valuemax={record.progress.total}
                    aria-valuemin={0}
                    aria-valuenow={complete}
                    className="broadcast-progress"
                    role="progressbar"
                  >
                    <span style={{ width: `${percentage}%` }} />
                  </div>
                )}

                {record.holdReason ? (
                  <p className="form-error">
                    {BROADCAST_HOLD_MESSAGES[record.holdReason]}
                  </p>
                ) : null}

                <dl className="broadcast-counts">
                  <div><dt>Total</dt><dd>{record.progress.total}</dd></div>
                  <div><dt>Passed to delivery</dt><dd>{record.progress.queued}</dd></div>
                  <div><dt>Pending</dt><dd>{record.progress.pending + record.progress.processing}</dd></div>
                  <div><dt>Suppressed</dt><dd>{record.progress.suppressed}</dd></div>
                  <div><dt>Failed</dt><dd>{record.progress.failed}</dd></div>
                  <div><dt>Cancelled</dt><dd>{record.progress.cancelled}</dd></div>
                </dl>

                <p className="template-meta">
                  {record.scheduledFor
                    ? `${
                        record.holdReason === "sending_unavailable"
                          ? "Tries again"
                          : waiting
                            ? "Waiting for the send limit; continues"
                            : "Scheduled"
                      } ${formatDateTime(record.scheduledFor, session.user.timezone)}`
                    : `Started ${formatDateTime(record.createdAt, session.user.timezone)}`} · updated{" "}
                  {formatDateTime(record.updatedAt, session.user.timezone)}
                </p>

                {record.status === "completed" && unsent > 0 ? (
                  <p className="template-meta">
                    Everything is queued, and {emails(unsent)} still {unsent === 1 ? "waits" : "wait"} for
                    the provider, for example because of its daily limit.
                  </p>
                ) : null}

                {failures ? (
                  <div className="broadcast-audience-changes">
                    <p>
                      {emails(failures.failed)} failed after being passed to delivery.{" "}
                      {failures.again > 0
                        ? `${failures.again === failures.failed ? "The" : `For ${failures.again} of them, the`} provider could not be reached, or refused the account or the sender's domain. `
                        : null}
                      <Link href="/app/logs?status=failed">See why under Emails</Link>
                    </p>
                    {canCreate && failures.again > 0 && record.status === "completed" ? (
                      <ConfirmForm
                        action={resendBroadcastEmailsAction}
                        message={`Send ${emails(failures.again)} of "${record.name}" again? Nobody who has opted out since gets it.`}
                      >
                        <input name="broadcastId" type="hidden" value={record.id} />
                        <ActionButton
                          aria-label={`Send ${emails(failures.again)} again: ${record.name}`}
                          className="btn btn-compact"
                        >
                          Send {emails(failures.again)} again
                        </ActionButton>
                      </ConfirmForm>
                    ) : null}
                  </div>
                ) : null}

                {shown === "scheduled" && !record.sourceAudienceId ? (
                  <p>
                    Its audience has been deleted. It still goes to the {people(record.progress.pending)} who{" "}
                    {record.progress.pending === 1 ? "was" : "were"} in it, unless you cancel it.
                  </p>
                ) : null}

                {withoutSender.has(record.id) &&
                (record.status === "scheduled" || record.status === "paused") ? (
                  <div className="broadcast-audience-changes">
                    {record.status === "scheduled" ? (
                      <p>
                        The API key or member that planned this will not be allowed to send when it is
                        due, so it will not go out unless somebody takes it over.
                      </p>
                    ) : null}
                    {canCreate ? (
                      <ConfirmForm
                        action={takeOverBroadcastAction}
                        message={`Take over "${record.name}"? It goes to ${people(record.progress.pending)}${record.status === "paused" ? ", starting now," : ""} under your account. Check first that you know who planned it.`}
                      >
                        <input name="broadcastId" type="hidden" value={record.id} />
                        <ActionButton
                          aria-label={`Take over: ${record.name}`}
                          className="btn btn-compact"
                        >
                          Take over
                        </ActionButton>
                      </ConfirmForm>
                    ) : null}
                  </div>
                ) : null}

                {changes ? (
                  <div className="broadcast-audience-changes">
                    <p>{audienceChangeText(changes)}</p>
                    {canControl ? (
                      <form action={refreshBroadcastAudienceAction}>
                        <input name="broadcastId" type="hidden" value={record.id} />
                        <input name="audienceId" type="hidden" value={record.sourceAudienceId ?? ""} />
                        <input name="version" type="hidden" value={record.updatedAt.getTime()} />
                        <ActionButton
                          aria-label={`Use the audience as it is now: ${record.name}`}
                          className="btn btn-compact"
                        >
                          Use the audience as it is now
                        </ActionButton>
                      </form>
                    ) : null}
                  </div>
                ) : null}

                <div className="broadcast-actions">
                  <Link
                    className="btn btn-compact"
                    href={`/app/broadcasts/${record.id}/preview`}
                  >
                    Open broadcast
                  </Link>
                  {canControl && record.status === "completed" && unsent > 0 ? (
                    <ConfirmForm
                      action={cancelBroadcastAction}
                      message={`Stop "${record.name}"? ${emails(unsent)} still waiting will not be sent.`}
                    >
                      <input name="broadcastId" type="hidden" value={record.id} />
                      <ActionButton className="btn btn-danger btn-compact">
                        Stop {emails(unsent)}
                      </ActionButton>
                    </ConfirmForm>
                  ) : null}
                  {canControl &&
                  (record.status === "scheduled" ||
                    record.status === "running" ||
                    record.status === "paused") ? (
                    <>
                    {shown === "running" ? (
                      <form action={pauseBroadcastAction}>
                        <input name="broadcastId" type="hidden" value={record.id} />
                        <ActionButton className="btn btn-compact">Pause</ActionButton>
                      </form>
                    ) : record.status === "paused" ? (
                      <form action={resumeBroadcastAction}>
                        <input name="broadcastId" type="hidden" value={record.id} />
                        <ActionButton className="btn btn-compact">Resume</ActionButton>
                      </form>
                    ) : null}
                    <ConfirmForm
                      action={cancelBroadcastAction}
                      message={`Permanently cancel "${record.name}"? Nobody else will get it.`}
                    >
                      <input name="broadcastId" type="hidden" value={record.id} />
                      <ActionButton className="btn btn-danger btn-compact">
                        Cancel broadcast
                      </ActionButton>
                    </ConfirmForm>
                    </>
                  ) : null}
                </div>
                {canDelete &&
                (shown === "scheduled" || shown === "completed" || shown === "cancelled") ? (
                  <details className="template-delete">
                    <summary>Delete broadcast</summary>
                    <form action={deleteBroadcastAction}>
                      <input name="broadcastId" type="hidden" value={record.id} />
                      <label className="confirmation-control">
                        <input name="confirm" required type="checkbox" value="yes" />{" "}
                        Permanently delete {record.name} and its recipient list
                        {unsent > 0 ? `, and stop the ${emails(unsent)} still waiting` : ""}
                      </label>
                      <ActionButton className="btn btn-danger btn-compact">
                        Delete permanently
                      </ActionButton>
                    </form>
                  </details>
                ) : null}
              </article>
            );
          })}
        </div>
      )}
    </section>
  );
}
