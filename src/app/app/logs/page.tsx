import Link from "next/link";
import { sendQueuedMessagesAction } from "./actions";
import {
  MessageLogTable,
  type MessageLogRow,
} from "./message-log-table";
import { Pager } from "@/components/ui/pager";
import { ActionButton } from "@/components/ui/submit-button";
import { can } from "@/lib/authorization";
import { firstSearchParam, safeNonNegativeIntParam } from "@/lib/console-flash";
import { listDomains } from "@/lib/domains";
import { MESSAGE_STATUSES, type MessageStatus } from "@/lib/email-core";
import { databaseBytes, databaseNearlyFull } from "@/lib/database-size";
import { jobsWorkerIsLive } from "@/lib/job-heartbeat";
import {
  MESSAGE_LOG_PAGE_SIZE,
  MESSAGE_LOG_SORTS,
  parseMessageLogOrder,
  parseMessageLogPage,
  parseMessageLogQuery,
  parseMessageLogSort,
  type MessageLogOrder,
  type MessageLogSort,
} from "@/lib/message-status-core";
import { getMessageDeliveryOverview } from "@/lib/message-statuses";
import { countHeldByDailyLimit } from "@/lib/daily-limit";
import { requireOrganization } from "@/lib/session";
import {
  formatDateTime,
  startOfCalendarDate,
  startOfNextCalendarDate,
} from "@/lib/time";

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

type LogsQuery = {
  dispatched?: string | string[];
  domain?: string | string[];
  error?: string | string[];
  from?: string | string[];
  order?: string | string[];
  page?: string | string[];
  q?: string | string[];
  remaining?: string | string[];
  sort?: string | string[];
  status?: string | string[];
  to?: string | string[];
};

function integerParam(value: unknown): number | null {
  return safeNonNegativeIntParam(firstSearchParam(value));
}

type LogsPageProps = {
  searchParams: Promise<LogsQuery>;
};

function messageStatus(value: string | undefined): MessageStatus | undefined {
  return MESSAGE_STATUSES.includes(value as MessageStatus)
    ? (value as MessageStatus)
    : undefined;
}

function eventTime(
  message: Awaited<
    ReturnType<typeof getMessageDeliveryOverview>
  >["messages"][number],
) {
  if (message.status === "sent") return message.sentAt;
  if (message.status === "failed") return message.failedAt;
  if (message.status === "cancelled") return message.cancelledAt;
  if (message.status === "sending") return message.leaseExpiresAt;
  return message.nextAttemptAt;
}

function eventLabel(status: string): string {
  if (status === "sent") return "Sent";
  if (status === "failed") return "Failed";
  if (status === "cancelled") return "Cancelled";
  if (status === "sending") return "Lease expires";
  return "Next attempt";
}

function logsHref(params: {
  domain?: string;
  from?: string;
  order?: MessageLogOrder;
  page?: number;
  q?: string;
  sort?: MessageLogSort;
  status?: string;
  to?: string;
}): string {
  const search = new URLSearchParams();
  if (params.q) search.set("q", params.q);
  if (params.status) search.set("status", params.status);
  if (params.domain) search.set("domain", params.domain);
  if (params.from) search.set("from", params.from);
  if (params.to) search.set("to", params.to);
  if (params.sort && params.sort !== "created") search.set("sort", params.sort);
  if (params.order && params.order !== "desc") search.set("order", params.order);
  if (params.page && params.page > 1) search.set("page", String(params.page));
  const query = search.toString();
  return query ? `/app/logs?${query}` : "/app/logs";
}

function nextOrder(
  currentSort: MessageLogSort,
  currentOrder: MessageLogOrder,
  nextSort: MessageLogSort,
): MessageLogOrder {
  if (currentSort === nextSort) return currentOrder === "asc" ? "desc" : "asc";
  return nextSort === "subject" || nextSort === "status" ? "asc" : "desc";
}

const SORT_LABELS: Record<MessageLogSort, string> = {
  attempts: "Attempts",
  created: "Queued time",
  status: "Status",
  subject: "Subject",
};

export default async function Logs({ searchParams }: LogsPageProps) {
  const [{ organization, session }, query] = await Promise.all([
    requireOrganization(),
    searchParams,
  ]);
  const canRead = can(organization.role, "messages.read");
  const canSend = can(organization.role, "messages.send");

  if (!canRead) {
    return (
      <section className="dashboard-wide">
        <h1 className="page-title">Emails</h1>
        <p className="page-sub">
          Durable queue and worker outcomes. Times use{" "}
          <code>{session.user.timezone}</code>.
        </p>
        <p className="empty-state">Your role cannot read delivery status.</p>
      </section>
    );
  }

  const errorQuery = firstSearchParam(query.error);
  const fromQuery = firstSearchParam(query.from);
  const toQuery = firstSearchParam(query.to);
  const statusQuery = firstSearchParam(query.status);
  const domainQuery = firstSearchParam(query.domain);
  const status = messageStatus(statusQuery);
  const domainId =
    domainQuery && UUID_PATTERN.test(domainQuery)
      ? domainQuery
      : undefined;
  const search = parseMessageLogQuery(firstSearchParam(query.q));
  const sort = parseMessageLogSort(firstSearchParam(query.sort));
  const order = parseMessageLogOrder(firstSearchParam(query.order));
  const requestedPage = parseMessageLogPage(firstSearchParam(query.page));
  let createdAtFrom = fromQuery
    ? startOfCalendarDate(fromQuery, session.user.timezone)
    : null;
  let createdAtBefore = toQuery
    ? startOfNextCalendarDate(toQuery, session.user.timezone)
    : null;
  const filterErrors: string[] = [];

  if (statusQuery && !status) filterErrors.push("Choose a valid status.");
  if (domainQuery && !domainId) filterErrors.push("Choose a valid domain.");
  if (fromQuery && !createdAtFrom) filterErrors.push("Choose a valid start date.");
  if (toQuery && !createdAtBefore) filterErrors.push("Choose a valid end date.");
  if (
    createdAtFrom &&
    createdAtBefore &&
    createdAtFrom.getTime() >= createdAtBefore.getTime()
  ) {
    filterErrors.push("The end date must be on or after the start date.");
    createdAtFrom = null;
    createdAtBefore = null;
  }

  const overviewInput = {
    actorUserId: session.user.id,
    createdAtBefore: createdAtBefore ?? undefined,
    createdAtFrom: createdAtFrom ?? undefined,
    domainId,
    limit: MESSAGE_LOG_PAGE_SIZE,
    orgId: organization.id,
    query: search,
    sort,
    sortDirection: order,
    status,
  };
  const [domains, firstPage, jobsLive, fullPercent, heldToday] = await Promise.all([
    listDomains({
      actorUserId: session.user.id,
      orgId: organization.id,
    }),
    getMessageDeliveryOverview({
      ...overviewInput,
      offset: (requestedPage - 1) * MESSAGE_LOG_PAGE_SIZE,
    }),
    jobsWorkerIsLive(),
    databaseBytes().then(databaseNearlyFull, () => null),
    countHeldByDailyLimit({ orgId: organization.id }),
  ]);
  const totalPages = Math.max(
    1,
    Math.ceil(firstPage.total / MESSAGE_LOG_PAGE_SIZE),
  );
  const page = Math.min(requestedPage, totalPages);
  const overview =
    page === requestedPage
      ? firstPage
      : {
          ...(await getMessageDeliveryOverview({
            ...overviewInput,
            includeCounts: false,
            offset: (page - 1) * MESSAGE_LOG_PAGE_SIZE,
          })),
          counts: firstPage.counts,
        };
  const domainNames = new Map(domains.map((domain) => [domain.id, domain.name]));
  const selectedDomain = domainId && domainNames.has(domainId) ? domainId : "";
  if (domainId && !selectedDomain) {
    filterErrors.push("That domain is no longer available in this organisation.");
  }
  const currentFilters = {
    domain: selectedDomain || undefined,
    from: createdAtFrom ? fromQuery : undefined,
    order,
    q: search,
    sort,
    status,
    to: createdAtBefore ? toQuery : undefined,
  };
  const rows: MessageLogRow[] = overview.messages.map((message) => {
    const stateTime = eventTime(message);
    return {
      attemptCount: message.attemptCount,
      createdAt: formatDateTime(message.createdAt, session.user.timezone),
      deliveryMode: message.deliveryMode,
      domainName: message.domainId
        ? (domainNames.get(message.domainId) ?? "Deleted domain")
        : message.deliveryMode === "test-sink"
          ? "Test sink"
          : "—",
      environment: message.environment,
      failureReason: message.failureReason,
      feedback: message.feedback,
      id: message.id,
      lastErrorCode: message.lastErrorCode,
      subject: message.subject,
      to: message.to,
      stateLabel: eventLabel(message.status),
      stateTime: stateTime
        ? formatDateTime(stateTime, session.user.timezone)
        : null,
      status: message.status,
    };
  });
  const hasFilters = Boolean(
    search || statusQuery || domainQuery || fromQuery || toQuery,
  );
  const rangeStart =
    overview.total === 0 ? 0 : (page - 1) * MESSAGE_LOG_PAGE_SIZE + 1;
  const rangeEnd = Math.min(page * MESSAGE_LOG_PAGE_SIZE, overview.total);
  const sortLinks = Object.fromEntries(
    MESSAGE_LOG_SORTS.map((key) => [
      key,
      logsHref({
        ...currentFilters,
        order: nextOrder(sort, order, key),
        sort: key,
      }),
    ]),
  ) as Record<MessageLogSort, string>;

  const pager = (label: string) => (
    <Pager
      href={(target) => logsHref({ ...currentFilters, page: target })}
      label={label}
      page={page}
      totalPages={totalPages}
    />
  );

  const dispatchedCount = integerParam(query.dispatched);
  const remainingCount = integerParam(query.remaining) ?? 0;

  return (
    <section className="dashboard-wide">
      <h1 className="page-title">Emails</h1>
      <p className="page-sub">
        Durable queue and worker outcomes. Search, filter, and sort every
        matching message. Open a row to read the subject and body. Calendar
        filters and timestamps use <code>{session.user.timezone}</code>; storage
        remains UTC.
      </p>

      {!jobsLive ? (
        <div className="form-error delivery-jobs-alert" role="alert">
          <p>
            Queued mail is not going out. The background job has not run in the
            last few minutes. Ask the operator to check the Worker&apos;s
            per-minute Cron Trigger and its <code>JOBS</code> queue.
          </p>
        </div>
      ) : null}

      {heldToday > 0 ? (
        <div className="form-error delivery-jobs-alert" role="alert">
          <p>
            The email provider&apos;s daily limit has been reached. {heldToday}{" "}
            {heldToday === 1 ? "email waits" : "emails wait"} for it, and so does everything else you
            send today, urgent or not. PaperBoy tries again every hour and loses nothing. If this
            happens often, ask the provider for a higher limit.
          </p>
        </div>
      ) : null}

      {fullPercent !== null ? (
        <div className="form-error delivery-jobs-alert" role="alert">
          <p>
            The database is {fullPercent}% full, and nothing can be sent or saved once it is
            full. Ask the operator to set <code>PAPERBOY_EMAIL_CONTENT_RETENTION_DAYS</code>,
            which removes the bodies of old emails.
          </p>
        </div>
      ) : null}

      {errorQuery === "forbidden" ? (
        <p className="form-error" role="alert">
          Your role cannot send queued mail.
        </p>
      ) : null}
      {errorQuery === "send" ? (
        <p className="form-error" role="alert">
          Queued mail could not be dispatched to the jobs queue. Check the
          Worker&apos;s <code>JOBS</code> queue binding and try again.
        </p>
      ) : null}
      {dispatchedCount !== null ? (
        <p className="form-success" role="status">
          Dispatched {dispatchedCount} queued message
          {dispatchedCount === 1 ? "" : "s"} to the jobs queue.{" "}
          {remainingCount} still queued
          {remainingCount > 0 ? " — dispatch again to continue." : "."}
        </p>
      ) : null}

      {canSend && firstPage.counts.queued > 0 ? (
        <form action={sendQueuedMessagesAction} className="delivery-send-queued">
          <p>
            {firstPage.counts.queued} message
            {firstPage.counts.queued === 1 ? "" : "s"} queued. Dispatch up to 25
            to the jobs queue now.
          </p>
          <ActionButton className="btn btn-primary">
            Send queued now
          </ActionButton>
        </form>
      ) : null}

      {filterErrors.length > 0 ? (
        <div className="form-error" role="alert">
          {filterErrors.map((error) => (
            <p key={error}>{error}</p>
          ))}
        </div>
      ) : null}

      <form className="card message-log-filters" method="get">
        <div className="field message-log-search">
          <label htmlFor="log-query">Search</label>
          <input
            defaultValue={search ?? ""}
            id="log-query"
            maxLength={200}
            name="q"
            placeholder="Subject, recipient, or sender"
            type="search"
          />
        </div>
        <div className="field">
          <label htmlFor="log-status">Status</label>
          <select defaultValue={status ?? ""} id="log-status" name="status">
            <option value="">All statuses</option>
            {MESSAGE_STATUSES.map((value) => (
              <option key={value} value={value}>
                {value}
              </option>
            ))}
          </select>
        </div>
        <div className="field">
          <label htmlFor="log-domain">Domain</label>
          <select defaultValue={selectedDomain} id="log-domain" name="domain">
            <option value="">All domains</option>
            {domains.map((domain) => (
              <option key={domain.id} value={domain.id}>
                {domain.name}
              </option>
            ))}
          </select>
        </div>
        <div className="field">
          <label htmlFor="log-from">From date</label>
          <input
            defaultValue={createdAtFrom ? fromQuery : ""}
            id="log-from"
            name="from"
            type="date"
          />
        </div>
        <div className="field">
          <label htmlFor="log-to">To date</label>
          <input
            defaultValue={createdAtBefore ? toQuery : ""}
            id="log-to"
            name="to"
            type="date"
          />
        </div>
        <div className="field">
          <label htmlFor="log-sort">Sort</label>
          <select defaultValue={sort} id="log-sort" name="sort">
            {MESSAGE_LOG_SORTS.map((value) => (
              <option key={value} value={value}>
                {SORT_LABELS[value]}
              </option>
            ))}
          </select>
        </div>
        <div className="field message-log-order">
          <label htmlFor="log-order">Order</label>
          <select defaultValue={order} id="log-order" name="order">
            <option value="desc">Newest first</option>
            <option value="asc">Oldest first</option>
          </select>
        </div>
        <div className="message-log-filter-actions">
          <button className="btn btn-primary" type="submit">
            Apply
          </button>
          {hasFilters ? <Link href="/app/logs">Clear</Link> : null}
        </div>
      </form>

      <dl className="delivery-counts">
        {MESSAGE_STATUSES.map((value) => (
          <div className={`delivery-count delivery-count-${value}`} key={value}>
            <dt>{value}</dt>
            <dd>{overview.counts[value]}</dd>
          </div>
        ))}
      </dl>

      <div className="message-log-toolbar">
        <p className="message-log-result-count">
          {overview.total === 0
            ? "No matching messages."
            : `Showing ${rangeStart}–${rangeEnd} of ${overview.total} matching message${overview.total === 1 ? "" : "s"}.`}
        </p>
        {pager("Email pages")}
      </div>
      <MessageLogTable
        canSend={canSend}
        order={order}
        rows={rows}
        sort={sort}
        sortLinks={sortLinks}
      />
      {overview.total > MESSAGE_LOG_PAGE_SIZE ? (
        <div className="message-log-toolbar pager-after">
          {pager("Email pages (end)")}
        </div>
      ) : null}
    </section>
  );
}
