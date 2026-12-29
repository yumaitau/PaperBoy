import { PageOrganization } from "@/components/ui/page-organization";
import { Pager } from "@/components/ui/pager";
import { TableScroll } from "@/components/ui/table-scroll";
import { TableTime } from "@/components/ui/table-time";
import { KeepFormInput } from "@/components/ui/keep-form-input";
import Link from "next/link";
import {
  createAudienceAction,
  createContactAction,
  deleteAudienceAction,
  deleteContactAction,
  deleteUnsubscribedContactsAction,
  importContactsAction,
  resubscribeContactAction,
  updateAudienceAction,
  updateContactAction,
  createSegmentAction,
  deleteSegmentAction,
} from "./actions";
import { ActionButton } from "@/components/ui/submit-button";
import {
  AudienceError,
  MAX_AUDIENCE_SEARCH_LENGTH,
  parseAudienceSearch,
} from "@/lib/audience-core";
import { getAudience, listAudiences, listContactPage } from "@/lib/audiences";
import { can } from "@/lib/authorization";
import { shownAs } from "@/lib/changed-fields";
import {
  firstSearchParam,
  safeConsoleErrorMessage,
  safeNonNegativeIntParam,
} from "@/lib/console-flash";
import { listSegments } from "@/lib/segments";
import { requireOrganization } from "@/lib/session";
import { formatDateTime } from "@/lib/time";

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

type Props = {
  searchParams: Promise<{
    audience?: string | string[];
    audienceQuery?: string | string[];
    contactPage?: string | string[];
    contactQuery?: string | string[];
    created?: string | string[];
    deleted?: string | string[];
    error?: string | string[];
    saved?: string | string[];
    unchanged?: string | string[];
    updated?: string | string[];
  }>;
};

function count(value: unknown) {
  return safeNonNegativeIntParam(firstSearchParam(value)) ?? 0;
}

function audiencesHref(params: {
  audience?: string;
  audienceQuery?: string | null;
  contactPage?: number;
  contactQuery?: string | null;
}): string {
  const search = new URLSearchParams();
  if (params.audience) search.set("audience", params.audience);
  if (params.audienceQuery) search.set("audienceQuery", params.audienceQuery);
  if (params.contactQuery) search.set("contactQuery", params.contactQuery);
  if (params.contactPage && params.contactPage > 1) {
    search.set("contactPage", String(params.contactPage));
  }
  const query = search.toString();
  return query ? `/app/audiences?${query}` : "/app/audiences";
}

/**
 * Resolves an explicitly selected audience that the sidebar search has filtered
 * out of view. Without this the `records[0]` fallback below would silently swap
 * the contact table over to a different audience's rows.
 */
async function selectedOutsideSearch(input: {
  actorUserId: string;
  audienceId: string;
  orgId: string;
}) {
  try {
    return await getAudience(input);
  } catch (error) {
    if (error instanceof AudienceError) return null;
    throw error;
  }
}

export default async function AudiencesPage({ searchParams }: Props) {
  const [{ organization, session }, status] = await Promise.all([
    requireOrganization(),
    searchParams,
  ]);
  const canRead = can(organization.role, "audiences.read");
  const canManage = can(organization.role, "audiences.manage");
  const canDelete = can(organization.role, "audiences.delete");
  const canMutate = canManage || canDelete;
  const canReadSegments = can(organization.role, "segments.read");
  const canManageSegments = can(organization.role, "segments.manage");
  const canDeleteSegments = can(organization.role, "segments.delete");
  const audienceQuery = parseAudienceSearch(firstSearchParam(status.audienceQuery));
  const contactQuery = parseAudienceSearch(firstSearchParam(status.contactQuery));
  const [segments, records] = await Promise.all([
    canReadSegments
      ? listSegments({ actorUserId: session.user.id, orgId: organization.id })
      : Promise.resolve([]),
    canRead
      ? listAudiences({
          actorUserId: session.user.id,
          orgId: organization.id,
          search: audienceQuery,
        })
      : Promise.resolve([]),
  ]);
  const errorMessage = safeConsoleErrorMessage(firstSearchParam(status.error));
  const savedKey = firstSearchParam(status.saved);
  const rawRequestedAudience = firstSearchParam(status.audience);
  const requestedAudience =
    rawRequestedAudience && UUID_PATTERN.test(rawRequestedAudience)
      ? rawRequestedAudience
      : undefined;
  const matched = records.find((record) => record.id === requestedAudience) ?? null;
  const selected =
    matched
    ?? (canRead && requestedAudience && audienceQuery
      ? await selectedOutsideSearch({
          actorUserId: session.user.id,
          audienceId: requestedAudience,
          orgId: organization.id,
        })
      : null)
    ?? records[0]
    ?? null;
  const contactPage = selected
    ? await listContactPage({
        actorUserId: session.user.id,
        audienceId: selected.id,
        orgId: organization.id,
        page: count(status.contactPage) || 1,
        search: contactQuery,
      })
    : { contacts: [], page: 1, total: 0, totalPages: 1 };
  const { contacts } = contactPage;
  const contactPager = (label: string) => (
    <Pager
      href={(target) =>
        audiencesHref({
          audience: selected?.id,
          audienceQuery,
          contactPage: target,
          contactQuery,
        })
      }
      label={label}
      page={contactPage.page}
      totalPages={contactPage.totalPages}
    />
  );
  // Counted from the audience itself, never from the filtered rows above: this
  // number labels the bulk delete, which always removes every unsubscribed
  // contact in the audience regardless of any search.
  const unsubscribedCount = selected
    ? Math.max(0, selected.contactCount - selected.activeContactCount)
    : 0;
  const saved =
    savedKey === "segment-created" ? "Segment created."
      : savedKey === "segment-deleted" ? "Segment deleted. Its contacts remain."
      : savedKey === "audience-created" ? "Audience created."
      : savedKey === "audience-updated" ? "Audience updated."
        : savedKey === "audience-deleted" ? "Audience and its contacts deleted."
          : savedKey === "contact-created" ? "Contact added."
            : savedKey === "contact-updated" ? "Contact updated."
            : savedKey === "contact-unchanged" ? "You had not changed that contact, so nothing was saved."
              : savedKey === "contact-resubscribed" ? "Contact subscribed again. New broadcasts include them."
              : savedKey === "contact-deleted" ? "Contact deleted."
                : savedKey === "unsubscribed-deleted"
                  ? `${count(status.deleted)} unsubscribed contact${count(status.deleted) === 1 ? "" : "s"} deleted.`
                  : savedKey === "contacts-imported"
                    ? `CSV imported: ${count(status.created)} created, ${count(status.updated)} updated, ${count(status.unchanged)} unchanged.`
                    : null;

  return (
    <section className="dashboard-wide">
      <h1 className="page-title">Audiences</h1>
      <p className="page-sub">
        Permission-based contacts for {organization.name}. Broadcasts snapshot
        an audience by ID. Times use <code>{session.user.timezone}</code>.
      </p>
      {saved ? <p className="form-success" role="status">{saved}</p> : null}
      {errorMessage ? <p className="form-error" role="alert">{errorMessage}</p> : null}

      <div className="card">
        <h2>Create audience</h2>
        {canManage ? (
          <form action={createAudienceAction} className="audience-create-form">
            <PageOrganization id={organization.id} />
            <KeepFormInput id="audience" />
            <div className="field">
              <label htmlFor="audience-name">Name</label>
              <input id="audience-name" maxLength={120} name="name" placeholder="Weekly readers" required type="text" />
            </div>
            <ActionButton className="btn btn-primary">Create audience</ActionButton>
          </form>
        ) : <p>Owners and admins manage audiences.</p>}
      </div>

      {!canRead ? <p className="empty-state">Your role cannot read audiences.</p> : (
        <div className="audience-layout">
          <aside className="card audience-picker">
            <h2>Audience list</h2>
            <form className="audience-search-form" method="get">
              <div className="field">
                <label htmlFor="audience-query">Search audiences</label>
                <input
                  defaultValue={audienceQuery ?? ""}
                  id="audience-query"
                  maxLength={MAX_AUDIENCE_SEARCH_LENGTH}
                  name="audienceQuery"
                  placeholder="Weekly"
                  type="search"
                />
              </div>
              {requestedAudience ? (
                <input name="audience" type="hidden" value={requestedAudience} />
              ) : null}
              {contactQuery ? (
                <input name="contactQuery" type="hidden" value={contactQuery} />
              ) : null}
              <div className="audience-search-actions">
                <button className="btn btn-compact" type="submit">Search</button>
                {audienceQuery ? (
                  <Link
                    className="btn btn-compact"
                    href={audiencesHref({ audience: requestedAudience, contactQuery })}
                  >
                    Clear
                  </Link>
                ) : null}
              </div>
            </form>
            {records.length === 0 ? (
              <p>{audienceQuery ? "No audiences match that search." : "No audiences yet."}</p>
            ) : (
              <ul>
                {records.map((record) => (
                  <li key={record.id}>
                    <Link
                      aria-current={selected?.id === record.id ? "page" : undefined}
                      href={audiencesHref({ audience: record.id, audienceQuery })}
                    >
                      <strong>{record.name}</strong>
                      <span>{record.activeContactCount} active · {record.contactCount} total</span>
                    </Link>
                  </li>
                ))}
              </ul>
            )}
          </aside>

          <div>
            {selected ? (
              <>
                <div className="card">
                  <div className="audience-heading">
                    <div>
                      <h2>{selected.name}</h2>
                      <p className="template-meta">
                        ID <code>{selected.id}</code> · updated {formatDateTime(selected.updatedAt, session.user.timezone)}
                      </p>
                    </div>
                    <span className="pill pill-muted">{selected.activeContactCount} active</span>
                  </div>
                  {canManage ? (
                    <form action={updateAudienceAction} className="audience-update-form">
                      <input name="audienceId" type="hidden" value={selected.id} />
                      <div className="field">
                        <label htmlFor="selected-audience-name">Audience name</label>
                        <input defaultValue={selected.name} id="selected-audience-name" maxLength={120} name="name" required />
                      </div>
                      <ActionButton className="btn btn-compact">Save name</ActionButton>
                    </form>
                  ) : null}
                  {canDelete ? (
                    <form action={deleteAudienceAction} className="audience-delete-form">
                      <input name="audienceId" type="hidden" value={selected.id} />
                      <label className="confirmation-control"><input name="confirm" required type="checkbox" value="yes" /> Delete this audience and all contacts</label>
                      <ActionButton className="btn btn-danger btn-compact">Delete audience</ActionButton>
                    </form>
                  ) : null}
                </div>

                {canManage ? (
                  <div className="card">
                    <h2>Add contact</h2>
                    <form action={createContactAction} className="contact-create-form">
                      <KeepFormInput id="contact" />
                      <input name="audienceId" type="hidden" value={selected.id} />
                      <div className="field">
                        <label htmlFor="contact-email">Email</label>
                        <input id="contact-email" maxLength={254} name="email" required type="email" />
                      </div>
                      <div className="field">
                        <label htmlFor="contact-name">Name</label>
                        <input id="contact-name" maxLength={200} name="name" />
                      </div>
                      <ActionButton className="btn btn-primary">Add contact</ActionButton>
                    </form>
                  </div>
                ) : null}

                {canManage ? (
                  <div className="card">
                    <h2>Import contacts</h2>
                    <form action={importContactsAction} className="contact-import-form">
                      <input name="audienceId" type="hidden" value={selected.id} />
                      <div className="field">
                        <label htmlFor="contact-csv">CSV file</label>
                        <input accept=".csv,text/csv" id="contact-csv" name="csv" required type="file" />
                        <p className="field-help">
                          UTF-8, at most 1 MiB per import. Header: <code>email</code> with optional <code>name</code>. PaperBoy has no audience or contact-count cap. Import only recipients who gave permission; PaperBoy has no purchased-list marketplace.
                        </p>
                      </div>
                      <ActionButton className="btn">Import contacts</ActionButton>
                    </form>
                  </div>
                ) : null}

                <div className="card">
                  <div className="audience-contacts-heading">
                    <div>
                      <h2>Contacts</h2>
                      <p>
                        {contactQuery
                          ? `${contactPage.total} of ${selected.contactCount} match · ${unsubscribedCount} unsubscribed in this audience`
                          : `${unsubscribedCount} unsubscribed`}
                      </p>
                    </div>
                    {canDelete && unsubscribedCount > 0 ? (
                      <form action={deleteUnsubscribedContactsAction} className="audience-bulk-delete-form">
                        <input name="audienceId" type="hidden" value={selected.id} />
                        {contactQuery ? (
                          <input name="contactQuery" type="hidden" value={contactQuery} />
                        ) : null}
                        <label className="confirmation-control">
                          <input
                            disabled={Boolean(contactQuery)}
                            name="confirm"
                            required
                            type="checkbox"
                            value="yes"
                          />
                          Confirm removal
                        </label>
                        <button
                          aria-describedby="audience-bulk-delete-note"
                          className="btn btn-danger btn-compact"
                          disabled={Boolean(contactQuery)}
                          type="submit"
                        >
                          Delete all {unsubscribedCount} unsubscribed
                        </button>
                      </form>
                    ) : null}
                  </div>

                  {canDelete && unsubscribedCount > 0 ? (
                    <p className="audience-bulk-delete-note" id="audience-bulk-delete-note">
                      Removes every unsubscribed contact row in this audience, never only the rows shown. People who used an unsubscribe link stay on the suppression list, so they stay opted out. Anybody whom an app or a member marked as unsubscribed is only remembered here, and gets mail again if you import them again.
                      {contactQuery
                        ? " Unavailable while a contact search is active; clear the search to delete."
                        : null}
                    </p>
                  ) : null}

                  <form className="contact-search-form" method="get">
                    <input name="audience" type="hidden" value={selected.id} />
                    {audienceQuery ? (
                      <input name="audienceQuery" type="hidden" value={audienceQuery} />
                    ) : null}
                    <div className="field">
                      <label htmlFor="contact-query">Search contacts</label>
                      <input
                        defaultValue={contactQuery ?? ""}
                        id="contact-query"
                        maxLength={MAX_AUDIENCE_SEARCH_LENGTH}
                        name="contactQuery"
                        placeholder="Email or name"
                        type="search"
                      />
                    </div>
                    <div className="contact-search-actions">
                      <button className="btn btn-compact" type="submit">Search</button>
                      {contactQuery ? (
                        <Link
                          className="btn btn-compact"
                          href={audiencesHref({ audience: selected.id, audienceQuery })}
                        >
                          Clear
                        </Link>
                      ) : null}
                    </div>
                  </form>
                  {contactPager("Contact pages")}
                  <TableScroll label="Contacts">
                    <table className="table contact-table">
                      <thead><tr><th scope="col">Email</th><th scope="col">Name</th><th scope="col">Status</th><th scope="col">Updated</th>{canMutate ? <th scope="col">Manage</th> : null}</tr></thead>
                      <tbody>
                        {contacts.length === 0 ? (
                          <tr><td colSpan={canMutate ? 5 : 4}>{contactQuery ? "No contacts match that search." : "No contacts in this audience."}</td></tr>
                        ) : contacts.map((contact) => (
                          <tr key={contact.id}>
                            <td>{canManage ? <input aria-label={`Email for ${contact.email}`} defaultValue={contact.email} form={`contact-${contact.id}`} maxLength={254} name="email" required type="email" /> : contact.email}</td>
                            <td>{canManage ? <input aria-label={`Name for ${contact.email}`} defaultValue={contact.name ?? ""} form={`contact-${contact.id}`} maxLength={200} name="name" /> : contact.name ?? "—"}</td>
                            <td>
                              {contact.unsubscribedAt ? (
                                <><span className="pill pill-muted">Unsubscribed</span><TableTime timeZone={session.user.timezone} value={contact.unsubscribedAt} /></>
                              ) : <span className="pill pill-accent">Active</span>}
                            </td>
                            <td><TableTime timeZone={session.user.timezone} value={contact.updatedAt} /></td>
                            {canMutate ? (
                              <td>
                                <div className="table-manage-actions">
                                  {canManage ? (
                                    <form action={updateContactAction} id={`contact-${contact.id}`}>
                                      <input name="audienceId" type="hidden" value={selected.id} />
                                      <input name="contactId" type="hidden" value={contact.id} />
                                      <input name={shownAs("email")} type="hidden" value={contact.email} />
                                      <input name={shownAs("name")} type="hidden" value={contact.name ?? ""} />
                                      <input name="contactPage" type="hidden" value={contactPage.page} />
                                      <input name="contactQuery" type="hidden" value={contactQuery ?? ""} />
                                      <ActionButton className="btn btn-compact">Save</ActionButton>
                                    </form>
                                  ) : null}
                                  {canManage && contact.unsubscribedAt ? (
                                    <details className="contact-delete">
                                      <summary>Subscribe again</summary>
                                      <form action={resubscribeContactAction} className="contact-delete-form">
                                        <input name="audienceId" type="hidden" value={selected.id} />
                                        <input name="contactId" type="hidden" value={contact.id} />
                                        <input name="contactPage" type="hidden" value={contactPage.page} />
                                        <input name="contactQuery" type="hidden" value={contactQuery ?? ""} />
                                        <label className="confirmation-control"><input name="confirm" required type="checkbox" value="yes" /> {contact.email} asked for mail again</label>
                                        <ActionButton className="btn btn-compact">Subscribe again</ActionButton>
                                      </form>
                                    </details>
                                  ) : null}
                                  {canDelete ? (
                                    <details className="contact-delete">
                                      <summary>Remove</summary>
                                      <form action={deleteContactAction} className="contact-delete-form">
                                        <input name="audienceId" type="hidden" value={selected.id} />
                                        <input name="contactId" type="hidden" value={contact.id} />
                                        <input name="contactPage" type="hidden" value={contactPage.page} />
                                        <input name="contactQuery" type="hidden" value={contactQuery ?? ""} />
                                        <label className="confirmation-control"><input name="confirm" required type="checkbox" value="yes" /> Remove {contact.email}</label>
                                        <ActionButton className="btn btn-danger btn-compact">Remove contact</ActionButton>
                                      </form>
                                    </details>
                                  ) : null}
                                </div>
                              </td>
                            ) : null}
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </TableScroll>
                  {contactPager("Contact pages (end)")}
                </div>
              </>
            ) : (
              <div className="card audience-empty-notice">
                <p className="empty-state-kicker">Return to sender</p>
                <h2>No audiences yet</h2>
                <p>Create an audience above, then add or import permission-based contacts.</p>
              </div>
            )}
          </div>
        </div>
      )}

      {canReadSegments ? (
        <div className="card segment-card">
          <h2>Segments</h2>
          <p>
            Org-wide contact groups used by the API and MCP. Deleting a segment
            removes the grouping only; its contacts stay.
          </p>
          {canManageSegments ? (
            <form action={createSegmentAction} className="audience-create-form">
              <PageOrganization id={organization.id} />
              <KeepFormInput id="segment" />
              <div className="field">
                <label htmlFor="segment-name">Name</label>
                <input id="segment-name" maxLength={120} name="name" placeholder="VIP readers" required type="text" />
              </div>
              <ActionButton className="btn btn-primary">Create segment</ActionButton>
            </form>
          ) : null}
          {segments.length === 0 ? (
            <p className="empty-state">No segments yet.</p>
          ) : (
            <TableScroll label="Segments">
              <table className="table">
                <thead>
                  <tr>
                    <th scope="col">Name</th>
                    <th scope="col">Contacts</th>
                    <th scope="col">Updated</th>
                    {canDeleteSegments ? <th scope="col">Action</th> : null}
                  </tr>
                </thead>
                <tbody>
                  {segments.map((segment) => (
                    <tr key={segment.id}>
                      <td>{segment.name}</td>
                      <td>{segment.contactCount}</td>
                      <td><TableTime timeZone={session.user.timezone} value={segment.updatedAt} /></td>
                      {canDeleteSegments ? (
                        <td>
                          <details className="template-delete">
                            <summary>Delete</summary>
                            <form action={deleteSegmentAction}>
                              <input name="segmentId" type="hidden" value={segment.id} />
                              <label className="confirmation-control">
                                <input name="confirm" required type="checkbox" value="yes" />{" "}
                                Delete {segment.name}
                              </label>
                              <ActionButton className="btn btn-danger btn-compact">
                                Delete segment
                              </ActionButton>
                            </form>
                          </details>
                        </td>
                      ) : null}
                    </tr>
                  ))}
                </tbody>
              </table>
            </TableScroll>
          )}
        </div>
      ) : null}
    </section>
  );
}
