import { DashboardHeader } from "@/components/dashboard/dashboard-header";
import { DateRangeControl } from "@/components/dashboard/date-range-control";
import { EmailActivityPanel } from "@/components/dashboard/email-activity-panel";
import { MetricsGrid } from "@/components/dashboard/metrics-grid";
import { RecentEmails } from "@/components/dashboard/recent-emails";
import { WelcomeNote } from "@/components/dashboard/welcome-note";
import { can } from "@/lib/authorization";
import { firstSearchParam } from "@/lib/console-flash";
import {
  dashboardRangeLabel,
  dashboardRangeParam,
  getPaperBoyDashboard,
  parseDashboardRange,
} from "@/lib/dashboard";
import { requireOrganization } from "@/lib/session";

type OverviewProps = {
  searchParams: Promise<{ range?: string | string[] }>;
};

/**
 * Renders the authenticated user's active-organization overview. Awaits the range
 * query and defaults missing or unsupported values to seven days. Dashboard queries
 * receive the user's ID and effective timezone; a single `now` anchors the reporting
 * window, range label, and recent-email ages. The range controls metrics, activity,
 * and the export link; recent emails remain the organization's latest messages
 * regardless of that range.
 */
export default async function Overview({ searchParams }: OverviewProps) {
  const [{ organization, session }, query] = await Promise.all([
    requireOrganization(),
    searchParams,
  ]);
  const range = parseDashboardRange(firstSearchParam(query.range));
  const now = new Date();
  const canSend = can(organization.role, "messages.send");
  const dashboard = await getPaperBoyDashboard({
    actorUserId: session.user.id,
    now,
    orgId: organization.id,
    range,
    timeZone: session.user.timezone,
  });
  const rangeLabel = dashboardRangeLabel({
    now,
    range,
    timeZone: session.user.timezone,
  });

  return (
    <section className="dashboard-overview">
      <DashboardHeader canSend={canSend} />

      <div className="dashboard-welcome-row">
        <WelcomeNote organizationName={organization.name} />
        <div className="dashboard-postmark">
          <div className="dashboard-reporting">
            <DateRangeControl label={rangeLabel} range={range} />
            <a
              className="btn btn-compact dashboard-export"
              href={`/app/overview/export?range=${dashboardRangeParam(range)}`}
            >
              Export CSV
            </a>
          </div>
        </div>
      </div>

      <MetricsGrid metrics={dashboard.metrics} />
      <p className="field-help">
        These count live mail. Mail sent with a test key reaches nobody; it is under Emails.
      </p>

      <div className="dashboard-analytics-grid">
        <EmailActivityPanel bucket={dashboard.bucket} data={dashboard.activity} />
        <RecentEmails canSend={canSend} emails={dashboard.recentEmails} now={now} />
      </div>
    </section>
  );
}
