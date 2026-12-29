import { PageOrganization } from "@/components/ui/page-organization";
import { TableScroll } from "@/components/ui/table-scroll";
import { TableTime } from "@/components/ui/table-time";
import { KeepFormInput } from "@/components/ui/keep-form-input";
import Link from "next/link";
import {
  createSuppressionAction,
  deleteSuppressionAction,
  importSuppressionsAction,
  updateSuppressionAction,
} from "./actions";
import { ActionButton } from "@/components/ui/submit-button";
import { can } from "@/lib/authorization";
import { shownAs } from "@/lib/changed-fields";
import {
  firstSearchParam,
  safeConsoleErrorMessage,
  safeConsoleSearchQuery,
  safeNonNegativeIntParam,
} from "@/lib/console-flash";
import { requireOrganization } from "@/lib/session";
import {
  isSuppressionReason,
  SUPPRESSION_REASONS,
  type SuppressionReason,
} from "@/lib/suppression-core";
import { listSuppressions } from "@/lib/suppressions";
import { formatDateTime } from "@/lib/time";

type SuppressionsPageProps = {
  searchParams: Promise<{
    created?: string | string[];
    error?: string | string[];
    query?: string | string[];
    reason?: string | string[];
    saved?: string | string[];
    unchanged?: string | string[];
    updated?: string | string[];
  }>;
};

const reasonLabels: Record<SuppressionReason, string> = {
  bounced: "Permanent bounce",
  complained: "Complaint",
  manual: "Manual",
  unsubscribed: "Unsubscribed",
};

function safeCount(value: unknown): number {
  return safeNonNegativeIntParam(firstSearchParam(value)) ?? 0;
}

export default async function SuppressionsPage({
  searchParams,
}: SuppressionsPageProps) {
  const [{ organization, session }, status] = await Promise.all([
    requireOrganization(),
    searchParams,
  ]);
  const canManage = can(organization.role, "suppressions.manage");
  const canDelete = can(organization.role, "suppressions.delete");
  const canMutate = canManage || canDelete;
  const canRead = can(organization.role, "suppressions.read");
  const rawReason = firstSearchParam(status.reason);
  const reason = isSuppressionReason(rawReason) ? rawReason : null;
  const query = safeConsoleSearchQuery(firstSearchParam(status.query), 254);
  const suppressions = canRead
    ? await listSuppressions({
        actorUserId: session.user.id,
        filter: { limit: 500, query, reason },
        orgId: organization.id,
      })
    : [];
  const errorMessage = safeConsoleErrorMessage(firstSearchParam(status.error));
  const savedKey = firstSearchParam(status.saved);
  const savedMessage =
    savedKey === "created"
      ? "Address suppressed. New sends will stop before provider delivery."
      : savedKey === "updated"
        ? "Suppression updated."
        : savedKey === "unchanged"
        ? "You had not changed that suppression, so nothing was saved."
        : savedKey === "deleted"
          ? "Suppression removed. The address may receive mail again, but broadcasts leave out a contact marked Unsubscribed until you subscribe it again under Lists."
          : savedKey === "imported"
            ? `CSV imported: ${safeCount(status.created)} created, ${safeCount(
                status.updated,
              )} strengthened, ${safeCount(status.unchanged)} unchanged.`
            : null;

  return (
    <section className="dashboard-wide">
      <h1 className="page-title">Suppressions</h1>
      <p className="page-sub">
        Organisation blocklist for {organization.name}. The gate runs before
        SMTP or Cloudflare delivery. Times use <code>{session.user.timezone}</code>.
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

      <div className="card">
        <h2>Add address</h2>
        {canManage ? (
          <form action={createSuppressionAction} className="suppression-create-form">
            <PageOrganization id={organization.id} />
            <KeepFormInput id="suppression" />
            <div className="field">
              <label htmlFor="suppression-email">Email</label>
              <input
                autoComplete="off"
                id="suppression-email"
                maxLength={254}
                name="email"
                placeholder="reader@example.net"
                required
                type="email"
              />
            </div>
            <div className="field">
              <label htmlFor="suppression-reason">Reason</label>
              <select defaultValue="manual" id="suppression-reason" name="reason">
                {SUPPRESSION_REASONS.map((value) => (
                  <option key={value} value={value}>
                    {reasonLabels[value]}
                  </option>
                ))}
              </select>
            </div>
            <ActionButton className="btn btn-primary">
              Suppress address
            </ActionButton>
          </form>
        ) : (
          <p>Owners and admins manage suppressions.</p>
        )}
      </div>

      <div className="card">
        <h2>Import CSV</h2>
        {canManage ? (
          <form
            action={importSuppressionsAction}
            className="suppression-import-form"
          >
              <PageOrganization id={organization.id} />
            <div className="field">
              <label htmlFor="suppression-csv">CSV file</label>
              <input
                accept=".csv,text/csv"
                id="suppression-csv"
                name="csv"
                required
                type="file"
              />
              <p className="field-help">
                UTF-8, at most 1 MiB and 5,000 rows. Header: <code>email</code>
                {" "}with optional <code>reason</code>. Duplicate rows keep the
                strongest reason: complaint, then bounce, unsubscribe, then manual.
              </p>
            </div>
            <ActionButton className="btn">
              Import suppressions
            </ActionButton>
          </form>
        ) : (
          <p>Owners and admins import suppressions.</p>
        )}
      </div>

      <div className="card">
        <div className="suppression-list-heading">
          <h2>Suppressed addresses</h2>
          <form className="suppression-filter-form" method="get">
            <div className="field">
              <label htmlFor="suppression-query">Search email</label>
              <input
                defaultValue={query}
                id="suppression-query"
                maxLength={254}
                name="query"
                placeholder="example.net"
                type="text"
              />
            </div>
            <div className="field">
              <label htmlFor="suppression-filter-reason">Reason</label>
              <select
                defaultValue={reason ?? ""}
                id="suppression-filter-reason"
                name="reason"
              >
                <option value="">All reasons</option>
                {SUPPRESSION_REASONS.map((value) => (
                  <option key={value} value={value}>
                    {reasonLabels[value]}
                  </option>
                ))}
              </select>
            </div>
            <button className="btn btn-compact" type="submit">
              Filter
            </button>
            {query || reason ? (
              <Link className="btn btn-compact" href="/app/suppressions">
                Clear
              </Link>
            ) : null}
          </form>
        </div>

        {!canRead ? (
          <p>Your role cannot read suppressions.</p>
        ) : (
          <TableScroll label="Suppressed addresses">
            <table className="table suppression-table">
              <thead>
                <tr>
                  <th scope="col">Email</th>
                  <th scope="col">Reason</th>
                  <th scope="col">Created</th>
                  <th scope="col">Updated</th>
                  {canMutate ? <th scope="col">Manage</th> : null}
                </tr>
              </thead>
              <tbody>
                {suppressions.length === 0 ? (
                  <tr>
                    <td colSpan={canMutate ? 5 : 4}>
                      {query || reason
                        ? "No suppressions match these filters."
                        : "No suppressed addresses yet."}
                    </td>
                  </tr>
                ) : (
                  suppressions.map((suppression) => (
                    <tr key={suppression.id}>
                      <td>
                        {canManage ? (
                          <input
                            aria-label={`Email for ${suppression.email}`}
                            defaultValue={suppression.email}
                            form={`update-suppression-${suppression.id}`}
                            maxLength={254}
                            name="email"
                            required
                            type="email"
                          />
                        ) : (
                          suppression.email
                        )}
                      </td>
                      <td>
                        {canManage ? (
                          <select
                            aria-label={`Reason for ${suppression.email}`}
                            defaultValue={suppression.reason}
                            form={`update-suppression-${suppression.id}`}
                            name="reason"
                          >
                            {SUPPRESSION_REASONS.map((value) => (
                              <option key={value} value={value}>
                                {reasonLabels[value]}
                              </option>
                            ))}
                          </select>
                        ) : (
                          <span className="pill pill-muted">
                            {reasonLabels[suppression.reason]}
                          </span>
                        )}
                      </td>
                      <td>
                        <TableTime timeZone={session.user.timezone} value={suppression.createdAt} />
                      </td>
                      <td>
                        <TableTime timeZone={session.user.timezone} value={suppression.updatedAt} />
                      </td>
                      {canMutate ? (
                        <td>
                          <div className="table-manage-actions">
                            {canManage ? (
                              <form
                                action={updateSuppressionAction}
                                id={`update-suppression-${suppression.id}`}
                              >
                                <input
                                  name="suppressionId"
                                  type="hidden"
                                  value={suppression.id}
                                />
                                <input name={shownAs("email")} type="hidden" value={suppression.email} />
                                <input name={shownAs("reason")} type="hidden" value={suppression.reason} />
                                <input name="filterQuery" type="hidden" value={query} />
                                <input name="filterReason" type="hidden" value={reason ?? ""} />
                                <ActionButton className="btn btn-compact">
                                  Save
                                </ActionButton>
                              </form>
                            ) : null}
                            {canDelete ? (
                              <form
                                action={deleteSuppressionAction}
                                className="suppression-delete-form"
                              >
                                <input
                                  name="suppressionId"
                                  type="hidden"
                                  value={suppression.id}
                                />
                                <input name="filterQuery" type="hidden" value={query} />
                                <input name="filterReason" type="hidden" value={reason ?? ""} />
                                <label className="confirmation-control">
                                  <input
                                    name="confirm"
                                    required
                                    type="checkbox"
                                    value="yes"
                                  />
                                  Confirm removal
                                </label>
                                <ActionButton
                                  className="btn btn-danger btn-compact"
                                >
                                  Remove
                                </ActionButton>
                              </form>
                            ) : null}
                          </div>
                        </td>
                      ) : null}
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </TableScroll>
        )}
        {suppressions.length === 500 ? (
          <p className="field-help">
            Showing the newest 500 matches. Narrow the search to find older entries.
          </p>
        ) : null}
      </div>
    </section>
  );
}
