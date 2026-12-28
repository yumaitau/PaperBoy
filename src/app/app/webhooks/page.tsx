import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import {
  deleteWebhookAction,
  replayFailedWebhookEventsAction,
  replayWebhookEventAction,
  setWebhookEnabledAction,
} from "./actions";
import { AddWebhookForm } from "./add-webhook-form";
import { ChangeAddressForm } from "./change-address-form";
import { ReplaceSecretForm } from "./replace-secret-form";
import { ConfirmForm } from "@/components/ui/confirm-form";
import { TableScroll } from "@/components/ui/table-scroll";
import { TableTime } from "@/components/ui/table-time";
import { ActionButton } from "@/components/ui/submit-button";
import { can } from "@/lib/authorization";
import {
  firstSearchParam,
  lookupFlashMessage,
  safeConsoleErrorMessage,
  safeNonNegativeIntParam,
} from "@/lib/console-flash";
import { requireOrganization } from "@/lib/session";
import { formatDateTime } from "@/lib/time";
import { WebhookError } from "@/lib/webhook-core";
import {
  countFailedWebhookEvents,
  getWebhookHealth,
  listWebhookEvents,
  listWebhooks,
  REPLAY_FAILED_LIMIT,
  type WebhookEventRecord,
  type WebhookHealth,
} from "@/lib/webhooks";

export const metadata: Metadata = { title: "Webhooks · PaperBoy" };

const PAGE_SIZE = 25;

const SAVED_MESSAGES: Record<string, string> = {
  deleted: "Endpoint deleted. Events still waiting for it were dropped.",
  off: "Endpoint turned off.",
  on: "Endpoint turned on.",
  replayed: "The event is on its way again.",
};

type WebhooksQuery = {
  after?: string | string[];
  error?: string | string[];
  left?: string | string[];
  saved?: string | string[];
  sent?: string | string[];
  show?: string | string[];
  webhook?: string | string[];
};

function webhooksHref(query: { after?: string; problems: boolean; webhook: string }): string {
  const search = new URLSearchParams({ webhook: query.webhook });
  if (query.problems) search.set("show", "problems");
  if (query.after) search.set("after", query.after);
  return `/app/webhooks?${search}`;
}

const number = (value: number) => value.toLocaleString("en-AU");

/** After "send all failed again": how many went, and whether any are left. */
function sentAgainMessage(query: WebhooksQuery): string | null {
  const sent = safeNonNegativeIntParam(firstSearchParam(query.sent));
  const left = safeNonNegativeIntParam(firstSearchParam(query.left));
  if (firstSearchParam(query.saved) !== "replayed-all" || sent === null) return null;
  if (sent === 0) return "No failed events were left to send again.";
  const back = `${sent === 1 ? "1 event is" : `${number(sent)} events are`} back in the queue`;
  return `${back}${left ? `, oldest first, and ${number(left)} more can follow` : ""}. Reload this page to see how they went.`;
}

/** What became of an event. "Delivered" would read as an email's own state. */
function outcome(event: WebhookEventRecord, on: boolean): { label: string; tone: string } {
  if (event.status === "delivered") return { label: "Accepted", tone: "sent" };
  if (event.status === "failed") return { label: "Failed", tone: "failed" };
  if (event.status === "sending") return { label: "Sending", tone: "sending" };
  if (!on) return { label: "Held", tone: "queued" };
  return event.failureReason
    ? { label: "Retrying", tone: "failed" }
    : { label: "Waiting", tone: "queued" };
}

function Health({ health, timeZone }: { health?: WebhookHealth; timeZone: string }) {
  if (!health) return <p>No events in the last 24 hours.</p>;
  const counts = [
    `${health.accepted} accepted${
      health.lastAcceptedAt ? `, most recently ${formatDateTime(health.lastAcceptedAt, timeZone)}` : ""
    }`,
    ...(health.retrying > 0 ? [`${health.retrying} being retried`] : []),
    ...(health.failed > 0 ? [`${health.failed} failed`] : []),
  ];
  return (
    <p className={health.retrying + health.failed > 0 ? "webhook-trouble" : undefined}>
      Last 24 hours: {counts.join("; ")}.
    </p>
  );
}

export default async function WebhooksPage({
  searchParams,
}: {
  searchParams: Promise<WebhooksQuery>;
}) {
  const [{ organization, session }, query] = await Promise.all([
    requireOrganization(),
    searchParams,
  ]);
  if (!can(organization.role, "webhooks.read")) {
    return (
      <section className="dashboard-wide">
        <h1 className="page-title">Webhooks</h1>
        <p className="empty-state">Your role cannot read webhooks.</p>
      </section>
    );
  }

  const actor = { actorUserId: session.user.id, orgId: organization.id };
  const canDelete = can(organization.role, "webhooks.delete");
  const canManage = can(organization.role, "webhooks.manage");
  const [endpoints, health] = await Promise.all([
    listWebhooks(actor),
    getWebhookHealth(actor),
  ]);
  const asked = firstSearchParam(query.webhook)?.toLowerCase();
  const open = endpoints.find(({ id }) => id === asked) ?? endpoints[0];
  const problems = firstSearchParam(query.show) === "problems";
  const after = firstSearchParam(query.after);
  // One more than is shown says whether there are older events.
  const events = open
    ? await listWebhookEvents({
        ...actor,
        limit: PAGE_SIZE + 1,
        webhookId: open.id,
        ...(after ? { after } : {}),
        refusedOnly: problems,
      }).catch((error: unknown) => {
        if (error instanceof WebhookError && error.code === "INVALID_LIST_FILTER") {
          redirect(webhooksHref({ problems, webhook: open.id }));
        }
        throw error;
      })
    : [];
  const shown = events.slice(0, PAGE_SIZE);
  // Newer events soon push an outage off the first page. Counting reads the whole
  // history, so an endpoint with no sign of a failure is spared it.
  const mayHaveFailed =
    problems ||
    Boolean(open && health.get(open.id)?.failed) ||
    shown.some(({ status }) => status === "failed");
  const failed =
    open?.enabled && canManage && mayHaveFailed
      ? await countFailedWebhookEvents({ ...actor, webhookId: open.id })
      : { events: 0, oldest: null };
  const errorMessage = safeConsoleErrorMessage(firstSearchParam(query.error));
  const savedMessage =
    lookupFlashMessage(SAVED_MESSAGES, firstSearchParam(query.saved)) ?? sentAgainMessage(query);

  return (
    <section className="dashboard-wide">
      <h1 className="page-title">Webhooks</h1>
      <p className="page-sub">
        PaperBoy posts a signed message to your endpoint for every email event, from queued and
        delivered to bounces and complaints, and for mail you receive.
      </p>

      {savedMessage ? (
        <p className="form-success" role="status">
          {savedMessage}
        </p>
      ) : null}
      {errorMessage ? (
        <p className="form-error" role="alert">
          {errorMessage}
        </p>
      ) : null}

      {canManage ? (
        <div className="card">
          <h2>Add an endpoint</h2>
          <p>
            It gets every event from this organisation, with a signature that proves PaperBoy sent
            it.{" "}
            <a href="/app/docs#guide-webhooks" rel="noopener" target="_blank">
              How to check the signature (opens in a new tab)
            </a>
          </p>
          <AddWebhookForm organizationId={organization.id} />
        </div>
      ) : null}

      {endpoints.length === 0 ? (
        <p className="empty-state">No endpoints yet.</p>
      ) : null}

      {endpoints.map((endpoint) => (
        <article className="card webhook-card" key={endpoint.id}>
          <div className="broadcast-heading">
            <div>
              <h2>{endpoint.url}</h2>
              <Health health={health.get(endpoint.id)} timeZone={session.user.timezone} />
              {endpoint.enabled ? null : (
                <p>
                  Off: new events are not recorded for this endpoint, and waiting ones are held until
                  you turn it on.
                </p>
              )}
            </div>
            <span className={`pill ${endpoint.enabled ? "pill-accent" : "pill-muted"}`}>
              {endpoint.enabled ? "On" : "Off"}
            </span>
          </div>

          <div className="broadcast-actions">
            {endpoint.id === open?.id ? null : (
              <Link
                aria-label={`Show events for ${endpoint.url}`}
                className="btn btn-compact"
                href={webhooksHref({ problems: false, webhook: endpoint.id })}
              >
                Show events
              </Link>
            )}
            {canManage ? (
              <form action={setWebhookEnabledAction}>
                <input name="webhookId" type="hidden" value={endpoint.id} />
                <input name="enabled" type="hidden" value={endpoint.enabled ? "no" : "yes"} />
                <ActionButton
                  aria-label={`${endpoint.enabled ? "Turn off" : "Turn on"} ${endpoint.url}`}
                  className="btn btn-compact"
                >
                  {endpoint.enabled ? "Turn off" : "Turn on"}
                </ActionButton>
              </form>
            ) : null}
            {canDelete ? (
              <ConfirmForm
                action={deleteWebhookAction}
                message={`Delete ${endpoint.url}? Its signing secret stops working for good, and events waiting for it are dropped.`}
              >
                <input name="webhookId" type="hidden" value={endpoint.id} />
                <ActionButton
                  aria-label={`Delete ${endpoint.url}`}
                  className="btn btn-danger btn-compact"
                >
                  Delete
                </ActionButton>
              </ConfirmForm>
            ) : null}
          </div>

          {canManage ? <ChangeAddressForm url={endpoint.url} webhookId={endpoint.id} /> : null}
          {canManage ? <ReplaceSecretForm url={endpoint.url} webhookId={endpoint.id} /> : null}

          {endpoint.id === open?.id ? (
            <div className="webhook-events">
              <div className="received-summary">
                <h3>{problems ? "Events with problems" : "Recent events"}</h3>
                <Link href={webhooksHref({ problems: !problems, webhook: endpoint.id })}>
                  {problems ? "Show all events" : "Show problems only"}
                </Link>
              </div>
              {failed.events > 1 && failed.oldest ? (
                <ConfirmForm
                  action={replayFailedWebhookEventsAction}
                  className="webhook-replay-all"
                  message={`Send ${number(Math.min(failed.events, REPLAY_FAILED_LIMIT))} failed events, the oldest from ${formatDateTime(failed.oldest, session.user.timezone)}, to ${endpoint.url} again?`}
                >
                  <input name="webhookId" type="hidden" value={endpoint.id} />
                  {problems ? <input name="show" type="hidden" value="problems" /> : null}
                  <ActionButton className="btn btn-compact">
                    {failed.events > REPLAY_FAILED_LIMIT
                      ? `Send the oldest ${number(REPLAY_FAILED_LIMIT)} of ${number(failed.events)} failed events again`
                      : `Send all ${number(failed.events)} failed events again`}
                  </ActionButton>
                </ConfirmForm>
              ) : null}
              {shown.length === 0 ? (
                <p className="empty-state">
                  {after
                    ? "No older events."
                    : problems
                      ? "No event has failed or is being retried."
                      : "Nothing has been sent to this endpoint yet."}
                </p>
              ) : (
                <TableScroll label="Webhook events">
                  <table className="table received-table webhook-events-table">
                    <thead>
                      <tr>
                        <th scope="col">Event</th>
                        <th scope="col">Result</th>
                        <th className="received-at" scope="col">
                          Attempts
                        </th>
                        <th className="received-at" scope="col">
                          Happened
                        </th>
                      </tr>
                    </thead>
                    <tbody>
                      {shown.map((event) => {
                        const name = event.eventType ? `email.${event.eventType}` : "Deleted event";
                        const happened = formatDateTime(event.createdAt, session.user.timezone);
                        const { label, tone } = outcome(event, endpoint.enabled);
                        return (
                          <tr key={event.id}>
                            <td>
                              {name}
                              <time
                                className="delivery-meta received-when"
                                dateTime={event.createdAt.toISOString()}
                              >
                                {happened}
                              </time>
                            </td>
                            <td>
                              <span className={`pill delivery-status-${tone}`}>{label}</span>
                              {event.failureReason ? (
                                <span className="delivery-meta">
                                  {event.failureReason}
                                  {label === "Retrying"
                                    ? ` Next try ${formatDateTime(event.nextAttemptAt, session.user.timezone)}.`
                                    : null}
                                </span>
                              ) : null}
                              {canManage && ["Failed", "Retrying"].includes(label) && endpoint.enabled ? (
                                <form action={replayWebhookEventAction} className="webhook-replay">
                                  <input name="webhookId" type="hidden" value={endpoint.id} />
                                  <input name="eventId" type="hidden" value={event.id} />
                                  {problems ? (
                                    <input name="show" type="hidden" value="problems" />
                                  ) : null}
                                  <ActionButton
                                    aria-label={`Send again: ${name}, ${happened}`}
                                    className="btn btn-compact"
                                  >
                                    Send again
                                  </ActionButton>
                                </form>
                              ) : null}
                            </td>
                            <td className="received-at">{event.attemptCount}</td>
                            <td className="received-at">
                              <TableTime timeZone={session.user.timezone} value={event.createdAt} />
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </TableScroll>
              )}
              {after || events.length > PAGE_SIZE ? (
                <nav aria-label="Webhook event pages" className="pager pager-after">
                  {after ? (
                    <Link href={webhooksHref({ problems, webhook: endpoint.id })}>Newest</Link>
                  ) : (
                    <span>Newest</span>
                  )}
                  {events.length > PAGE_SIZE ? (
                    <Link
                      href={webhooksHref({
                        after: shown.at(-1)?.id,
                        problems,
                        webhook: endpoint.id,
                      })}
                    >
                      Older
                    </Link>
                  ) : (
                    <span>Older</span>
                  )}
                </nav>
              ) : null}
            </div>
          ) : null}
        </article>
      ))}
    </section>
  );
}
