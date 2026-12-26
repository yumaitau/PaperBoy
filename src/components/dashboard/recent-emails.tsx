import { Mail, MoveRight } from "lucide-react";
import Link from "next/link";
import { PaperCard } from "@/components/paper/paper-card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import type { DashboardEmail, DashboardEmailStatus } from "@/lib/dashboard";

function statusLabel(status: DashboardEmailStatus): string {
  if (status === "complained") return "Complaint";
  return status.charAt(0).toUpperCase() + status.slice(1);
}

function ageLabel(value: string, now: Date): string {
  const rawElapsed = now.getTime() - new Date(value).getTime();
  if (!Number.isFinite(rawElapsed)) return "just now";
  const elapsed = Math.max(0, rawElapsed);
  const minutes = Math.floor(elapsed / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  return `${days}d ago`;
}

/**
 * Renders emails in caller-supplied order without sorting or truncation, with status
 * badges and relative ages calculated against the supplied `now` on each render.
 * Future timestamps and ages under a minute display as "just now". An empty list
 * shows a send-email prompt; the header always links to the full email log.
 */
export function RecentEmails({
  canSend,
  emails,
  now,
}: {
  canSend: boolean;
  emails: DashboardEmail[];
  now: Date;
}) {
  return (
    <PaperCard className="recent-emails-panel">
      <header className="paper-panel-header recent-emails-header">
        <h2>Recent emails</h2>
        <Link href="/app/logs">View all</Link>
      </header>

      {emails.length ? (
        <ol className="recent-email-list">
          {emails.map((email) => (
            <li key={email.id}>
              <Mail aria-hidden="true" className="recent-email-icon" strokeWidth={1.6} />
              <span className="recent-email-copy">
                <strong>{email.subject.trim() || "(no subject)"}</strong>
                <small>to: {email.recipient}</small>
              </span>
              <Badge variant={email.status}>{statusLabel(email.status)}</Badge>
              <time dateTime={email.createdAt}>{ageLabel(email.createdAt, now)}</time>
            </li>
          ))}
        </ol>
      ) : (
        <div className="postal-empty-state">
          <p>No emails have been sent yet.</p>
          {canSend ? (
            <Button asChild size="sm" variant="paper">
              <Link href="/app/send">
                Send an email
                <MoveRight aria-hidden="true" />
              </Link>
            </Button>
          ) : null}
        </div>
      )}
    </PaperCard>
  );
}
