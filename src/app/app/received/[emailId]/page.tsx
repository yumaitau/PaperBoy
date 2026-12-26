import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { can } from "@/lib/authorization";
import { byteSize } from "@/lib/byte-size";
import { firstSearchParam } from "@/lib/console-flash";
import { openReceivedEmail, readReceivedEmailAttachment } from "@/lib/inbound";
import { MessageStatusError } from "@/lib/message-status-core";
import { withInlinePictures } from "@/lib/received-email-view";
import { requireOrganization } from "@/lib/session";
import {
  hasRemoteContent,
  templateBrowserPreviewDocument,
} from "@/lib/template-browser-preview";
import { formatDateTime } from "@/lib/time";

export const metadata: Metadata = { title: "Received email · PaperBoy" };

type ReceivedEmailPageProps = {
  params: Promise<{ emailId: string }>;
  searchParams: Promise<{ pictures?: string | string[] }>;
};

export default async function ReceivedEmailPage({
  params,
  searchParams,
}: ReceivedEmailPageProps) {
  const [{ organization, session }, { emailId }, query] = await Promise.all([
    requireOrganization(),
    params,
    searchParams,
  ]);
  if (!can(organization.role, "messages.read")) notFound();

  const reader = { actorUserId: session.user.id, orgId: organization.id };
  const { attachments, email } = await openReceivedEmail({
    ...reader,
    receivedEmailId: emailId,
  }).catch((error: unknown) => {
    if (error instanceof MessageStatusError) notFound();
    throw error;
  });
  const html =
    email.html &&
    (await withInlinePictures({
      attachments,
      html: email.html,
      read: async (attachmentId) =>
        (await readReceivedEmailAttachment({ ...reader, attachmentId, receivedEmailId: email.id }))
          .bytes,
    }));
  const subject = email.subject.trim() || "(no subject)";
  const showPictures = firstSearchParam(query.pictures) === "shown";
  const people = [
    ["From", [email.from]],
    ["To", email.to],
    ["Cc", email.cc],
    ["Bcc", email.bcc],
  ] as const;

  return (
    <section>
      <Link href="/app/received">← Back to received mail</Link>
      <h1 className="page-title received-title">{subject}</h1>
      <p className="page-sub">
        Received {formatDateTime(email.createdAt, session.user.timezone)}
        {email.environment === "live" ? null : (
          <>
            {" "}
            <span className="pill pill-muted">Test</span>
          </>
        )}
      </p>

      <div className="card">
        <dl className="message-detail-list">
          {people.map(([label, addresses]) =>
            addresses.length > 0 ? (
              <div key={label}>
                <dt>{label}</dt>
                <dd>{addresses.join(", ")}</dd>
              </div>
            ) : null,
          )}
        </dl>
      </div>

      <div className="card">
        <h2>Message</h2>
        {html ? (
          <>
            {!showPictures && hasRemoteContent(html) ? (
              <p className="field-help received-privacy">
                Pictures from the internet are hidden, so the sender cannot tell that this was
                opened.{" "}
                <Link href={`/app/received/${email.id}?pictures=shown`}>Show pictures</Link>
              </p>
            ) : null}
            <iframe
              className="received-frame"
              referrerPolicy="no-referrer"
              sandbox="allow-popups allow-popups-to-escape-sandbox"
              srcDoc={templateBrowserPreviewDocument(html, {
                received: true,
                remoteContent: showPictures,
              })}
              title={`Message: ${subject}`}
            />
            {email.text ? (
              <details className="message-body-text-details">
                <summary>Plain text</summary>
                <pre className="message-body-text">{email.text}</pre>
              </details>
            ) : null}
          </>
        ) : email.text ? (
          <pre className="received-text">{email.text}</pre>
        ) : (
          <p className="empty-state">This message has no text.</p>
        )}
      </div>

      {attachments.length > 0 ? (
        <div className="card">
          <h2>Attachments</h2>
          <p className="field-help">
            PaperBoy does not scan attachments. Open only what you expected.
          </p>
          <ul className="message-attachment-list">
            {attachments.map((attachment) => (
              <li key={attachment.id}>
                <a
                  download
                  href={`/app/received/${email.id}/attachments/${attachment.id}`}
                >
                  {attachment.filename}
                </a>
                <small>
                  {attachment.contentType} · {byteSize(attachment.byteSize)}
                </small>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </section>
  );
}
