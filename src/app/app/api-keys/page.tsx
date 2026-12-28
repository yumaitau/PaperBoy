import { TableScroll } from "@/components/ui/table-scroll";
import { TableTime } from "@/components/ui/table-time";
import { ConfirmForm } from "@/components/ui/confirm-form";
import { deleteApiKeyAction, revokeApiKeyAction } from "./actions";
import { ApiKeyForm } from "./api-key-form";
import { ActionButton } from "@/components/ui/submit-button";
import { listApiKeyAuditEvents, listApiKeys } from "@/lib/api-keys";
import type { ApiKeyAuditDetails } from "@/lib/api-key-audit-core";
import {
  formatApiKeyDisplay,
  isApiKeyEnvironment,
} from "@/lib/api-key-crypto";
import { can } from "@/lib/authorization";
import { firstSearchParam, safeConsoleErrorMessage } from "@/lib/console-flash";
import { requireOrganization } from "@/lib/session";
import { formatDateTime } from "@/lib/time";

type ApiKeysPageProps = {
  searchParams: Promise<{
    error?: string | string[];
    saved?: string | string[];
  }>;
};

const AUDIT_ACTION_LABELS = {
  created: "Created",
  deleted: "Deleted",
  revoked: "Revoked",
  updated: "Updated",
} as const;

function auditDetailText(
  action: string,
  details: ApiKeyAuditDetails | null,
  expiresAt: Date | null,
  timezone: string,
): string {
  if (action === "created") {
    return expiresAt
      ? `Expires ${formatDateTime(expiresAt, timezone)}`
      : "No expiry";
  }

  if (action === "revoked" && details?.reason === "member_removed") {
    return "Creator left the organisation";
  }

  if (action === "updated" && details?.changes) {
    const parts: string[] = [];

    if (details.changes.name) {
      parts.push(`Renamed to "${details.changes.name.to}"`);
    }

    if (details.changes.scopes) {
      parts.push("Scopes changed");
    }

    return parts.join(", ");
  }

  return "";
}

export default async function ApiKeysPage({ searchParams }: ApiKeysPageProps) {
  const [{ organization, session }, status] = await Promise.all([
    requireOrganization(),
    searchParams,
  ]);
  const canCreate = can(organization.role, "apiKeys.create");
  const canRead = can(organization.role, "apiKeys.read");
  const canRevoke = can(organization.role, "apiKeys.revoke");
  const [keys, auditEvents] = canRead
    ? await Promise.all([
        listApiKeys({
          actorUserId: session.user.id,
          orgId: organization.id,
        }),
        listApiKeyAuditEvents({
          actorUserId: session.user.id,
          orgId: organization.id,
        }),
      ])
    : [[], []];
  const now = new Date();
  const columnCount = canRevoke ? 7 : 6;
  const errorMessage = safeConsoleErrorMessage(firstSearchParam(status.error));
  const saved = firstSearchParam(status.saved);

  return (
    <section className="dashboard-wide">
      <h1 className="page-title">API keys</h1>
      <p className="page-sub">
        Bearer credentials for {organization.name}.
      </p>

      {saved === "revoked" ? (
        <p className="form-success" role="status">
          API key revoked. Requests using it now receive 401.
        </p>
      ) : null}
      {errorMessage ? (
        <p className="form-error" role="alert">
          {errorMessage}
        </p>
      ) : null}

      {saved === "deleted" ? (
        <p className="form-success" role="status">
          API key permanently deleted.
        </p>
      ) : null}

      <div className="card">
        <h2>Create key</h2>
        {canCreate ? (
          <>
            <p>
              Keys belong to this PaperBoy deployment. The raw key appears once
              and is never stored by PaperBoy. Keys never expire unless you set
              an expiry.
            </p>
            <ApiKeyForm organizationId={organization.id} />
          </>
        ) : (
          <p>Owners and admins create API keys.</p>
        )}
      </div>

      {canRead ? (
        <div className="card">
          <h2>Keys</h2>
          <TableScroll label="API keys">
            <table className="table api-key-table">
              <thead>
                <tr>
                  <th scope="col">Name</th>
                  <th scope="col">Key</th>
                  <th scope="col">Created</th>
                  <th scope="col">Expires</th>
                  <th scope="col">Last used</th>
                  <th scope="col">Status</th>
                  {canRevoke ? <th scope="col">Action</th> : null}
                </tr>
              </thead>
              <tbody>
                {keys.length === 0 ? (
                  <tr>
                    <td colSpan={columnCount}>No API keys yet.</td>
                  </tr>
                ) : (
                  keys.map((key) => {
                    const environment = isApiKeyEnvironment(key.environment)
                      ? key.environment
                      : "live";
                    const isRevoked = Boolean(key.revokedAt);
                    const isExpired =
                      !isRevoked &&
                      key.expiresAt !== null &&
                      key.expiresAt.getTime() <= now.getTime();

                    return (
                      <tr key={key.id}>
                        <td>
                          {key.name}
                        </td>
                        <td>
                          <code>
                            {formatApiKeyDisplay(environment, key.keyId)}
                          </code>
                        </td>
                        <td>
                          <TableTime timeZone={session.user.timezone} value={key.createdAt} />
                        </td>
                        <td>
                          {key.expiresAt ? (
                            <TableTime timeZone={session.user.timezone} value={key.expiresAt} />
                          ) : (
                            "Never"
                          )}
                        </td>
                        <td>
                          {key.lastUsedAt ? (
                            <TableTime timeZone={session.user.timezone} value={key.lastUsedAt} />
                          ) : (
                            "Never"
                          )}
                        </td>
                        <td>
                          <span
                            className={`pill ${
                              isRevoked || isExpired
                                ? "pill-muted"
                                : "pill-accent"
                            }`}
                          >
                            {isRevoked
                              ? "Revoked"
                              : isExpired
                                ? "Expired"
                                : "Active"}
                          </span>
                        </td>
                        {canRevoke ? (
                          <td>
                            {!isRevoked ? (
                              <ConfirmForm
                                action={revokeApiKeyAction}
                                message={`Revoke "${key.name}"? Requests that use it are refused straight away, and it cannot be turned back on.`}
                              >
                                <input
                                  name="apiKeyId"
                                  type="hidden"
                                  value={key.id}
                                />
                                <ActionButton
                                  aria-label={`Revoke API key ${key.name}`}
                                  className="btn btn-danger btn-compact"
                                >
                                  Revoke
                                </ActionButton>
                              </ConfirmForm>
                            ) : (
                              <ConfirmForm
                                action={deleteApiKeyAction}
                                message={`Permanently delete "${key.name}"? Its audit history is kept, but the key cannot be restored.`}
                              >
                                <input
                                  name="apiKeyId"
                                  type="hidden"
                                  value={key.id}
                                />
                                <ActionButton
                                  aria-label={`Delete API key ${key.name}`}
                                  className="btn btn-danger btn-compact"
                                >
                                  Delete
                                </ActionButton>
                              </ConfirmForm>
                            )}
                          </td>
                        ) : null}
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </TableScroll>
        </div>
      ) : (
        <div className="card">
          <h2>Keys</h2>
          <p>Owners and admins can view API key metadata.</p>
        </div>
      )}

      {canRead ? (
        <div className="card">
          <h2>Audit log</h2>
          <p>
            Key creation, changes, revocation and deletion for this
            organisation. Events are kept after a key is deleted.
          </p>
          <TableScroll label="API key audit log">
            <table className="table api-key-table">
              <thead>
                <tr>
                  <th scope="col">When</th>
                  <th scope="col">Event</th>
                  <th scope="col">Key</th>
                  <th scope="col">Actor</th>
                  <th scope="col">Details</th>
                </tr>
              </thead>
              <tbody>
                {auditEvents.length === 0 ? (
                  <tr>
                    <td colSpan={5}>No API key activity yet.</td>
                  </tr>
                ) : (
                  auditEvents.map((event) => {
                    const environment = isApiKeyEnvironment(event.environment)
                      ? event.environment
                      : "live";
                    const actor =
                      event.actorName || event.actorEmail || "Deleted user";
                    const detail = auditDetailText(
                      event.action,
                      event.details,
                      event.expiresAt,
                      session.user.timezone,
                    );

                    return (
                      <tr key={event.id}>
                        <td>
                          <TableTime timeZone={session.user.timezone} value={event.createdAt} />
                        </td>
                        <td>
                          {Object.hasOwn(AUDIT_ACTION_LABELS, event.action)
                            ? AUDIT_ACTION_LABELS[
                                event.action as keyof typeof AUDIT_ACTION_LABELS
                              ]
                            : event.action}
                        </td>
                        <td>
                          {event.keyName}
                          <br />
                          <code>
                            {formatApiKeyDisplay(environment, event.keyPublicId)}
                          </code>
                        </td>
                        <td>
                          {actor}
                          {event.viaApiKeyId ? (
                            <>
                              <br />
                              <span className="page-sub">via API key</span>
                            </>
                          ) : null}
                        </td>
                        <td>{detail}</td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </TableScroll>
        </div>
      ) : null}
    </section>
  );
}
