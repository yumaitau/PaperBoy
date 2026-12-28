import type { Metadata } from "next";
import Link from "next/link";
import { Pager } from "@/components/ui/pager";
import { TableScroll } from "@/components/ui/table-scroll";
import { TableTime } from "@/components/ui/table-time";
import { MAX_AUDIENCE_SEARCH_LENGTH, parseAudienceSearch } from "@/lib/audience-core";
import { can } from "@/lib/authorization";
import { mailboxAddress } from "@/lib/email-core";
import { firstSearchParam, safeNonNegativeIntParam } from "@/lib/console-flash";
import { listReceivedEmailPage } from "@/lib/inbound";
import { receivedHref } from "@/lib/received-email-view";
import { requireOrganization } from "@/lib/session";
import { formatDateTime } from "@/lib/time";

export const metadata: Metadata = { title: "Received · PaperBoy" };

type ReceivedPageProps = {
  searchParams: Promise<{ page?: string | string[]; q?: string | string[] }>;
};

export default async function ReceivedPage({ searchParams }: ReceivedPageProps) {
  const [{ organization, session }, query] = await Promise.all([
    requireOrganization(),
    searchParams,
  ]);
  if (!can(organization.role, "messages.read")) {
    return (
      <section className="dashboard-wide">
        <h1 className="page-title">Received</h1>
        <p className="empty-state">Your role cannot read received mail.</p>
      </section>
    );
  }

  const search = parseAudienceSearch(firstSearchParam(query.q));
  const { emails, page, total, totalPages } = await listReceivedEmailPage({
    actorUserId: session.user.id,
    orgId: organization.id,
    page: safeNonNegativeIntParam(firstSearchParam(query.page)) ?? 1,
    search,
  });
  const pager = (label: string) => (
    <Pager
      href={(target) => receivedHref({ page: target, search })}
      label={label}
      page={page}
      totalPages={totalPages}
    />
  );

  return (
    <section className="dashboard-wide">
      <h1 className="page-title">Received</h1>
      <p className="page-sub">
        Mail sent to your verified domains, newest first. Out-of-office replies and bounce
        reports are not kept.
      </p>

      {total === 0 && !search ? (
        <div className="card received-empty">
          <h2>No mail has arrived yet</h2>
          <p>
            Replies and other mail appear here once a verified domain delivers to PaperBoy. In
            Cloudflare Email Routing, send that domain&apos;s catch-all address to the PaperBoy
            Worker.
          </p>
        </div>
      ) : (
        <div className="card">
          <form action="/app/received" className="contact-search-form" method="get">
            <div className="field">
              <label htmlFor="received-query">Search received mail</label>
              <input
                defaultValue={search ?? ""}
                id="received-query"
                maxLength={MAX_AUDIENCE_SEARCH_LENGTH}
                name="q"
                placeholder="Sender, recipient, or subject"
                type="search"
              />
            </div>
            <div className="contact-search-actions">
              <button className="btn btn-compact" type="submit">
                Search
              </button>
              {search ? (
                <Link className="btn btn-compact" href="/app/received">
                  Clear
                </Link>
              ) : null}
            </div>
          </form>
          {emails.length === 0 ? (
            <p className="empty-state">No received mail matches that search.</p>
          ) : (
            <>
              <div className="received-summary">
                <p>
                  {total} {total === 1 ? "email" : "emails"}
                  {search ? " match" : ""}
                </p>
                {pager("Received mail pages")}
              </div>
              <TableScroll label="Received mail">
                <table className="table received-table">
                  <thead>
                    <tr>
                      <th scope="col">Email</th>
                      <th className="received-to" scope="col">To</th>
                      <th className="received-at" scope="col">Received</th>
                    </tr>
                  </thead>
                  <tbody>
                    {emails.map((email) => (
                      <tr key={email.id}>
                        <td>
                          <Link
                            className="received-subject"
                            href={receivedHref({ emailId: email.id, page, search })}
                          >
                            {email.subject.trim() || "(no subject)"}
                          </Link>
                          <span className="received-from">{email.from}</span>
                          <time
                            className="delivery-meta received-when"
                            dateTime={email.createdAt.toISOString()}
                          >
                            {formatDateTime(email.createdAt, session.user.timezone)}
                          </time>
                          {email.attachmentCount > 0 ? (
                            <span className="delivery-meta">
                              {email.attachmentCount}{" "}
                              {email.attachmentCount === 1 ? "attachment" : "attachments"}
                            </span>
                          ) : null}
                          {email.environment === "live" ? null : (
                            <span className="pill pill-muted">Test</span>
                          )}
                        </td>
                        <td className="received-to">{email.to.map(mailboxAddress).join(", ")}</td>
                        <td className="received-at">
                          <TableTime timeZone={session.user.timezone} value={email.createdAt} />
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </TableScroll>
              {pager("Received mail pages, below the table")}
            </>
          )}
        </div>
      )}
    </section>
  );
}
