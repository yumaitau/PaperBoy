import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import {
  deleteWebhookAction,
  replayWebhookEventAction,
  setWebhookEnabledAction,
} from "./actions";
import { AddWebhookForm } from "./add-webhook-form";
import { ConfirmForm } from "@/components/ui/confirm-form";
import { TableScroll } from "@/components/ui/table-scroll";
import { TableTime } from "@/components/ui/table-time";
import { can } from "@/lib/authorization";
import {
  firstSearchParam,
  lookupFlashMessage,
  safeConsoleErrorMessage,
} from "@/lib/console-flash";
import { requireOrganization } from "@/lib/session";
import { formatDateTime } from "@/lib/time";
import { WebhookError } from "@/lib/webhook-core";
import { listWebhookEvents, listWebhooks } from "@/lib/webhooks";

export const metadata: Metadata = { title: "Webhooks · PaperBoy" };

const PAGE_SIZE = 25;

const SAVED_MESSAGES: Record<string, string> = {
  deleted: "Endpoint deleted. Events still waiting for it were dropped.",
  off: "Endpoint turned off. New events are not sent to it.",
  on: "Endpoint turned on.",
  replayed: "The event is on its way again.",
};

type WebhooksQuery = {
  after?: string | string[];
  error?: string | string[];
  saved?: string | string[];
  status?: string | string[];
  webhook?: string | string[];
};

function webhooksHref(query: { after?: string; failed: boolean; webhook: string }): string {
  const search = new URLSearchParams({ webhook: query.webhook });
  if (query.failed) search.set("status", "failed");
  if (query.after) search.set("after", query.after);
  return `/app/webhooks?${search}`;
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
  const endpoints = await listWebhooks(actor);
  const asked = firstSearchParam(query.webhook)?.toLowerCase();
  const open = endpoints.find(({ id }) => id === asked) ?? endpoints[0];
  const failed = firstSearchParam(query.status) === "failed";
  const after = firstSearchParam(query.after);
  // One more than is shown says whether there are older events.
  const events = open
    ? await listWebhookEvents({
        ...actor,
        limit: PAGE_SIZE + 1,
        webhookId: open.id,
        ...(after ? { after } : {}),
        ...(failed ? { status: "failed" } : {}),
      }).catch((error: unknown) => {
        if (error instanceof WebhookError && error.code === "INVALID_LIST_FILTER") {
          redirect(webhooksHref({ failed, webhook: open.id }));
        }
        throw error;
      })
    : [];
  const shown = events.slice(0, PAGE_SIZE);
  const errorMessage = safeConsoleErrorMessage(firstSearchParam(query.error));
  const savedMessage = lookupFlashMessage(SAVED_MESSAGES, firstSearchParam(query.saved));

  return (
    <section className="dashboard-wide">
      <h1 className="page-title">Webhooks</h1>
      <p className="page-sub">
        PaperBoy posts a signed message to your endpoint when an email is queued, delivered,
        bounced, opened, or received.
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
            It gets every event from this organisation. Use the signing secret to check that a
            message came from PaperBoy; the <Link href="/app/docs">API docs</Link> show how.
          </p>
          <AddWebhookForm />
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
              <p>Added {formatDateTime(endpoint.createdAt, session.user.timezone)}</p>
            </div>
            <span className={`pill ${endpoint.enabled ? "pill-accent" : "pill-muted"}`}>
              {endpoint.enabled ? "On" : "Off"}
            </span>
          </div>

          <div className="broadcast-actions">
            {endpoint.id === open?.id ? null : (
              <Link
                className="btn btn-compact"
                href={webhooksHref({ failed: false, webhook: endpoint.id })}
              >
                Show events
              </Link>
            )}
            {canManage ? (
              <form action={setWebhookEnabledAction}>
                <input name="webhookId" type="hidden" value={endpoint.id} />
                <input name="enabled" type="hidden" value={endpoint.enabled ? "no" : "yes"} />
                <button className="btn btn-compact" type="submit">
                  {endpoint.enabled ? "Turn off" : "Turn on"}
                </button>
              </form>
            ) : null}
            {canDelete ? (
              <ConfirmForm
                action={deleteWebhookAction}
                message={`Delete ${endpoint.url}? Its signing secret stops working for good.`}
              >
                <input name="webhookId" type="hidden" value={endpoint.id} />
                <button className="btn btn-danger btn-compact" type="submit">
                  Delete
                </button>
              </ConfirmForm>
            ) : null}
          </div>

          {endpoint.id === open?.id ? (
            <div className="webhook-events">
              <div className="received-summary">
                <h3>{failed ? "Failed events" : "Recent events"}</h3>
                <Link href={webhooksHref({ failed: !failed, webhook: endpoint.id })}>
                  {failed ? "Show all events" : "Show failed only"}
                </Link>
              </div>
              {shown.length === 0 ? (
                <p className="empty-state">
                  {after
                    ? "No older events."
                    : failed
                      ? "No failed events."
                      : "Nothing has been sent to this endpoint yet."}
                </p>
              ) : (
                <TableScroll label="Webhook events">
                  <table className="table webhook-events-table">
                    <thead>
                      <tr>
                        <th scope="col">Event</th>
                        <th scope="col">Result</th>
                        <th scope="col">Attempts</th>
                        <th scope="col">Happened</th>
                        {canManage ? <th scope="col">Action</th> : null}
                      </tr>
                    </thead>
                    <tbody>
                      {shown.map((event) => (
                        <tr key={event.id}>
                          <td>{event.eventType ? `email.${event.eventType}` : "Deleted event"}</td>
                          <td>
                            <span
                              className={`pill delivery-status-${
                                event.status === "delivered" ? "sent" : event.status
                              }`}
                            >
                              {event.status}
                            </span>
                            {event.failureReason ? (
                              <span className="delivery-meta">{event.failureReason}</span>
                            ) : null}
                          </td>
                          <td>{event.attemptCount}</td>
                          <td>
                            <TableTime timeZone={session.user.timezone} value={event.createdAt} />
                          </td>
                          {canManage ? (
                            <td>
                              {event.status === "failed" && endpoint.enabled ? (
                                <form action={replayWebhookEventAction}>
                                  <input name="webhookId" type="hidden" value={endpoint.id} />
                                  <input name="eventId" type="hidden" value={event.id} />
                                  {failed ? (
                                    <input name="status" type="hidden" value="failed" />
                                  ) : null}
                                  <button className="btn btn-compact" type="submit">
                                    Send again
                                  </button>
                                </form>
                              ) : (
                                "—"
                              )}
                            </td>
                          ) : null}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </TableScroll>
              )}
              {after || events.length > PAGE_SIZE ? (
                <nav aria-label="Webhook event pages" className="pager">
                  {after ? (
                    <Link href={webhooksHref({ failed, webhook: endpoint.id })}>Newest</Link>
                  ) : (
                    <span>Newest</span>
                  )}
                  {events.length > PAGE_SIZE ? (
                    <Link
                      href={webhooksHref({
                        after: shown.at(-1)?.id,
                        failed,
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
