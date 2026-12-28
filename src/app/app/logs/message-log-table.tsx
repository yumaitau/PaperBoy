"use client";

import { useRouter } from "next/navigation";
import { TableScroll } from "@/components/ui/table-scroll";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
} from "react";
import { SandboxedHtmlPreview } from "@/components/broadcasts/sandboxed-html-preview";
import { byteSize } from "@/lib/byte-size";
import type { MessageLogOrder, MessageLogSort } from "@/lib/message-status-core";
import { templateBrowserPreviewDocument } from "@/lib/template-browser-preview";
import {
  getMessageDrawerAction,
  retryMessageAction,
  type MessageDrawerResult,
} from "./actions";

export type MessageLogRow = {
  attemptCount: number;
  createdAt: string;
  deliveryMode: string;
  domainName: string;
  environment: string;
  failureReason: string | null;
  feedback: "bounced" | "complained" | null;
  id: string;
  lastErrorCode: string | null;
  subject: string;
  to: string[];
  stateLabel: string;
  stateTime: string | null;
  status: "cancelled" | "failed" | "queued" | "sending" | "sent";
};

function SortHeader({
  active,
  children,
  href,
  order,
}: {
  active: boolean;
  children: string;
  href: string;
  order: MessageLogOrder;
}) {
  return (
    <th aria-sort={active ? (order === "asc" ? "ascending" : "descending") : "none"} scope="col">
      <a className={active ? "message-log-sort is-active" : "message-log-sort"} href={href}>
        {children}
        {active ? (order === "asc" ? " ↑" : " ↓") : ""}
      </a>
    </th>
  );
}

/**
 * Render supplied log rows and fetch authorized details on row activation.
 * Request tokens discard results for a closed or superseded drawer. Message HTML
 * uses the sandboxed preview; recipient/header/CID metadata renders as text.
 * Sorting uses supplied links, and download visibility follows the server result.
 */
/** The delivery mode only adds information when it differs from the environment. */
function deliveryLabel(message: { deliveryMode: string; environment: string }): string {
  return message.deliveryMode === message.environment
    ? message.environment
    : `${message.environment} · ${message.deliveryMode}`;
}

export function MessageLogTable({
  canSend,
  order,
  rows,
  sort,
  sortLinks,
}: {
  canSend: boolean;
  order: MessageLogOrder;
  rows: MessageLogRow[];
  sort: MessageLogSort;
  sortLinks: Record<MessageLogSort, string>;
}) {
  const [selected, setSelected] = useState<MessageLogRow | null>(null);
  const [result, setResult] = useState<MessageDrawerResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [retry, setRetry] = useState<
    { state: "idle" | "sending" | "queued" } | { error: string; state: "refused" }
  >({ state: "idle" });
  const router = useRouter();
  const drawer = useRef<HTMLDialogElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  const triggerElement = useRef<HTMLElement | null>(null);
  const requestToken = useRef(0);

  const close = useCallback(() => {
    requestToken.current += 1;
    setSelected(null);
    setResult(null);
    setLoading(false);
    setRetry({ state: "idle" });
    // The page behind takes focus again only once the drawer is closed.
    drawer.current?.close();
    const trigger = triggerElement.current;
    triggerElement.current = null;
    if (trigger?.isConnected) {
      trigger.focus();
    }
  }, []);

  useEffect(() => {
    return () => {
      requestToken.current += 1;
    };
  }, []);

  useEffect(() => {
    // Opened as a modal, the browser keeps focus and scrolling in the drawer.
    if (selected && !drawer.current?.open) drawer.current?.showModal();
  }, [selected]);

  async function open(row: MessageLogRow, trigger?: HTMLElement | null) {
    if (trigger) {
      triggerElement.current = trigger;
    } else if (document.activeElement instanceof HTMLElement) {
      triggerElement.current = document.activeElement;
    }
    const token = requestToken.current + 1;
    requestToken.current = token;
    setSelected(row);
    setResult(null);
    setRetry({ state: "idle" });
    setLoading(true);
    try {
      const loaded = await getMessageDrawerAction(row.id);
      if (requestToken.current !== token) return;
      setResult(loaded);
    } catch {
      if (requestToken.current !== token) return;
      setResult({ error: "Could not load that message.", ok: false });
    } finally {
      if (requestToken.current === token) {
        setLoading(false);
      }
    }
  }

  async function sendAgain(messageId: string) {
    const token = requestToken.current;
    setRetry({ state: "sending" });
    let outcome: MessageDrawerResult;
    try {
      outcome = await retryMessageAction(messageId);
    } catch {
      outcome = { error: "The email could not be queued. Try again.", ok: false };
    }
    if (outcome.ok) router.refresh();
    if (requestToken.current !== token) return;
    if (outcome.ok) {
      setResult(outcome);
      setRetry({ state: "queued" });
      closeButton.current?.focus();
    } else {
      setRetry({ error: outcome.error, state: "refused" });
    }
  }

  function openFromKeyboard(
    event: KeyboardEvent<HTMLTableRowElement>,
    row: MessageLogRow,
  ) {
    if (event.key !== "Enter" && event.key !== " ") return;
    event.preventDefault();
    void open(row, event.currentTarget);
  }

  const previewDocument = useMemo(
    () =>
      result?.ok && result.message.html
        ? templateBrowserPreviewDocument(result.message.html)
        : null,
    [result],
  );

  return (
    <>
      {rows.length === 0 ? (
        <p className="empty-state">No messages match these filters.</p>
      ) : (
        <>
          <p className="field-help message-log-help">
            Select a row to read the subject, body, and event timeline without
            leaving this page. Column headers change sort order.
          </p>
          <TableScroll label="Matching messages">
            <table className="table delivery-table message-log-table">
              <thead>
                <tr>
                  <SortHeader
                    active={sort === "subject"}
                    href={sortLinks.subject}
                    order={order}
                  >
                    Email
                  </SortHeader>
                  <SortHeader
                    active={sort === "status"}
                    href={sortLinks.status}
                    order={order}
                  >
                    State
                  </SortHeader>
                  <th scope="col">Domain</th>
                  <SortHeader
                    active={sort === "attempts"}
                    href={sortLinks.attempts}
                    order={order}
                  >
                    Attempts
                  </SortHeader>
                  <SortHeader
                    active={sort === "created"}
                    href={sortLinks.created}
                    order={order}
                  >
                    Queued
                  </SortHeader>
                  <th scope="col">State time</th>
                  <th scope="col">Failure</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((row) => (
                  <tr
                    aria-label={`Open ${row.subject || "email"}`}
                    className="message-log-row"
                    key={row.id}
                    onClick={(event) => void open(row, event.currentTarget)}
                    onKeyDown={(event) => openFromKeyboard(event, row)}
                    tabIndex={0}
                  >
                    <td>
                      <strong className="message-log-subject">
                        {row.subject.trim() || "(no subject)"}
                      </strong>
                      <span className="delivery-meta">
                        {row.to.length > 0 ? `to ${row.to.join(", ")}` : "No recipients"}
                      </span>
                      <span className="delivery-meta">
                        {deliveryLabel(row)}
                      </span>
                      <span className="row-open-hint">View email</span>
                    </td>
                    <td>
                      <span className={`pill delivery-status-${row.status}`}>
                        {row.status}
                      </span>
                      {row.feedback ? (
                        <span className="pill delivery-feedback">
                          {row.feedback === "bounced" ? "Bounced" : "Spam complaint"}
                        </span>
                      ) : null}
                    </td>
                    <td>{row.domainName}</td>
                    <td>{row.attemptCount}</td>
                    <td>{row.createdAt}</td>
                    <td>
                      {row.stateTime ? (
                        <>
                          <span className="delivery-meta">{row.stateLabel}</span>
                          {row.stateTime}
                        </>
                      ) : (
                        "—"
                      )}
                    </td>
                    <td>
                      {row.failureReason ? (
                        <>
                          {row.lastErrorCode ? <code>{row.lastErrorCode}</code> : null}
                          <span className="delivery-failure">
                            {row.failureReason}
                          </span>
                        </>
                      ) : (
                        "—"
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </TableScroll>
        </>
      )}

      {selected ? (
        <dialog
          aria-busy={loading}
          aria-labelledby="message-drawer-title"
          className="message-drawer-backdrop"
          onCancel={(event) => {
            event.preventDefault();
            close();
          }}
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) close();
          }}
          ref={drawer}
        >
          <div className="message-drawer">
            <div className="message-drawer-heading">
              <div>
                <p className="eyebrow">Email</p>
                <h2 id="message-drawer-title">
                  {result?.ok
                    ? result.message.subject.trim() || "(no subject)"
                    : selected.subject.trim() || "Email"}
                </h2>
                <code>{selected.id}</code>
              </div>
              <button
                aria-label="Close email"
                className="btn btn-compact"
                onClick={close}
                ref={closeButton}
                type="button"
              >
                Close
              </button>
            </div>

            {loading ? (
              <p className="empty-state">Loading email…</p>
            ) : result?.ok === false ? (
              <p className="form-error" role="alert">
                {result.error}
              </p>
            ) : result?.ok ? (
              <div className="message-drawer-content">
                <div className="message-drawer-status">
                  <span
                    className={`pill delivery-status-${result.message.status}`}
                  >
                    {result.message.status}
                  </span>
                  <span>
                    {deliveryLabel(result.message)}
                  </span>
                  <span>Times use {result.timeZone}</span>
                </div>

                <dl className="message-detail-list">
                  <div>
                    <dt>From</dt>
                    <dd>{result.message.from}</dd>
                  </div>
                  <div>
                    <dt>To</dt>
                    <dd>{result.message.to.join(", ")}</dd>
                  </div>
                  {result.message.cc.length > 0 ? (
                    <div>
                      <dt>Cc</dt>
                      <dd>{result.message.cc.join(", ")}</dd>
                    </div>
                  ) : null}
                  {result.message.bcc.length > 0 ? (
                    <div>
                      <dt>Bcc</dt>
                      <dd>{result.message.bcc.join(", ")}</dd>
                    </div>
                  ) : null}
                  {Object.keys(result.message.headers).length > 0 ? (
                    <div>
                      <dt>Headers</dt>
                      <dd>
                        {Object.entries(result.message.headers).map(
                          ([name, value]) => (
                            <div key={name}>
                              <code>{name}</code>: {value}
                            </div>
                          ),
                        )}
                      </dd>
                    </div>
                  ) : null}
                  <div>
                    <dt>Subject</dt>
                    <dd>{result.message.subject.trim() || "(no subject)"}</dd>
                  </div>
                  <div>
                    <dt>Queued</dt>
                    <dd>{result.message.createdAt}</dd>
                  </div>
                  <div>
                    <dt>Updated</dt>
                    <dd>{result.message.updatedAt}</dd>
                  </div>
                  <div>
                    <dt>Attempts</dt>
                    <dd>{result.message.attemptCount}</dd>
                  </div>
                  {result.message.sentAt ? (
                    <div>
                      <dt>Sent</dt>
                      <dd>{result.message.sentAt}</dd>
                    </div>
                  ) : null}
                  {result.message.nextAttemptAt ? (
                    <div>
                      <dt>Next attempt</dt>
                      <dd>{result.message.nextAttemptAt}</dd>
                    </div>
                  ) : null}
                </dl>

                {retry.state === "queued" ? (
                  <p className="form-success" role="status">
                    Queued to send again.
                  </p>
                ) : null}

                {result.message.failureReason ? (
                  <div className="message-drawer-failure">
                    <strong>Failure</strong>
                    <p>
                      {result.message.lastErrorCode ? (
                        <code>{result.message.lastErrorCode}</code>
                      ) : null}{" "}
                      {result.message.failureReason}
                    </p>
                    {canSend && result.message.status === "failed" ? (
                      <div className="message-drawer-retry">
                        <button
                          aria-disabled={retry.state === "sending"}
                          className="btn btn-compact"
                          onClick={() => {
                            if (retry.state !== "sending") {
                              void sendAgain(result.message.id);
                            }
                          }}
                          type="button"
                        >
                          {retry.state === "sending" ? "Queueing…" : "Send again"}
                        </button>
                        {retry.state === "refused" ? (
                          <p role="alert">{retry.error}</p>
                        ) : null}
                      </div>
                    ) : null}
                  </div>
                ) : null}

                <section className="message-drawer-section">
                  <h3>Body</h3>
                  {previewDocument ? (
                    <div className="message-body-preview">
                      <SandboxedHtmlPreview
                        html={previewDocument}
                        title={result.message.subject || "Email body"}
                      />
                    </div>
                  ) : null}
                  {result.message.text && result.message.html ? (
                    <details className="message-body-text-details">
                      <summary>Plain text</summary>
                      <pre className="message-body-text">{result.message.text}</pre>
                    </details>
                  ) : null}
                  {result.message.text && !result.message.html ? (
                    <pre className="message-body-text">{result.message.text}</pre>
                  ) : null}
                  {!result.message.html && !result.message.text ? (
                    <p>The body of this email is no longer stored.</p>
                  ) : null}
                </section>

                <section className="message-drawer-section">
                  <h3>Attachments</h3>
                  {result.message.attachments.length === 0 ? (
                    <p>None.</p>
                  ) : (
                    <ul className="message-attachment-list">
                      {result.message.attachments.map((attachment) => (
                        <li key={attachment.id}>
                          <span>{attachment.filename}</span>
                          <small>
                            {attachment.contentType} · {byteSize(attachment.size)}
                            {attachment.contentId !== null ? (
                              <> · CID: <code className="break-all">{attachment.contentId}</code></>
                            ) : null}
                          </small>
                        </li>
                      ))}
                    </ul>
                  )}
                </section>

                <section className="message-drawer-section">
                  <h3>Event timeline</h3>
                  {result.events.length === 0 ? (
                    <p>No events recorded.</p>
                  ) : (
                    <ol className="message-event-timeline">
                      {result.events.map((event) => (
                        <li key={event.id}>
                          <span
                            className={`pill message-event-${event.type}`}
                          >
                            {event.type}
                          </span>
                          <time>{event.createdAt}</time>
                        </li>
                      ))}
                    </ol>
                  )}
                </section>

                {result.canDownloadMime ? (
                  <section className="message-drawer-section mime-download">
                    <h3>Raw MIME</h3>
                    <p>
                      The download is an unsigned reconstruction of stored
                      fields. Provider-owned Cloudflare DKIM and ARC signatures
                      are not stored by PaperBoy.
                    </p>
                    <a
                      className="btn"
                      href={`/app/logs/${encodeURIComponent(result.message.id)}/mime`}
                    >
                      Download MIME (.eml)
                    </a>
                  </section>
                ) : null}
              </div>
            ) : null}
          </div>
        </dialog>
      ) : null}
    </>
  );
}
