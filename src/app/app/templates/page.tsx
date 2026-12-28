import { PageOrganization } from "@/components/ui/page-organization";
import {
  createTemplateAction,
  deleteTemplateAction,
  duplicateTemplateAction,
  publishTemplateAction,
  updateTemplateAction,
} from "./actions";
import Link from "next/link";
import { TemplateHtmlEditor } from "@/components/templates/template-html-editor";
import { KeepFormInput } from "@/components/ui/keep-form-input";
import { WarnUnsaved } from "@/components/ui/warn-unsaved";
import { TableScroll } from "@/components/ui/table-scroll";
import { TableTime } from "@/components/ui/table-time";
import { ActionButton } from "@/components/ui/submit-button";
import { can } from "@/lib/authorization";
import {
  firstSearchParam,
  lookupFlashMessage,
  safeConsoleErrorMessage,
} from "@/lib/console-flash";
import { requireOrganization } from "@/lib/session";
import { formatDateTime } from "@/lib/time";
import { TemplateError } from "@/lib/template-core";
import { getTemplate, listTemplateSummaries } from "@/lib/templates";

type TemplatesPageProps = {
  searchParams: Promise<{
    error?: string | string[];
    saved?: string | string[];
    template?: string | string[];
  }>;
};

const savedMessages: Record<string, string> = {
  created: "Template created.",
  deleted: "Template deleted.",
  duplicated: "This is a copy. Nothing is sent with it until you publish it.",
  published: "Template published. It is ready for broadcasts.",
  updated: "Template updated.",
};

async function openTemplate(input: Parameters<typeof getTemplate>[0]) {
  try {
    return await getTemplate(input);
  } catch (error) {
    if (error instanceof TemplateError && error.code === "TEMPLATE_NOT_FOUND") return null;
    throw error;
  }
}

export default async function TemplatesPage({
  searchParams,
}: TemplatesPageProps) {
  const [{ organization, session }, status] = await Promise.all([
    requireOrganization(),
    searchParams,
  ]);
  const canCreate = can(organization.role, "templates.create");
  const canDelete = can(organization.role, "templates.delete");
  const canRead = can(organization.role, "templates.read");
  const canUpdate = can(organization.role, "templates.update");
  const actor = { actorUserId: session.user.id, orgId: organization.id };
  const templateId = firstSearchParam(status.template);
  const [templates, selected] = canRead
    ? await Promise.all([
        listTemplateSummaries(actor),
        templateId ? openTemplate({ ...actor, templateId }) : null,
      ])
    : [[], null];
  const errorMessage =
    safeConsoleErrorMessage(firstSearchParam(status.error)) ??
    (templateId && canRead && !selected ? "That template is no longer available." : null);
  const savedMessage = lookupFlashMessage(
    savedMessages,
    firstSearchParam(status.saved),
  );

  return (
    <section className="dashboard-wide">
      <h1 className="page-title">Email templates</h1>
      <p className="page-sub">
        Reusable subject, HTML, and plain-text content for {organization.name}.
        Times use <code>{session.user.timezone}</code>.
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

      {canRead ? (
        <div className="card">
          <div className="template-heading">
            <h2>Saved templates</h2>
            {selected && canCreate ? (
              <Link className="btn btn-compact" href="/app/templates#template-editor">
                New template
              </Link>
            ) : null}
          </div>
          {templates.length === 0 ? (
            <p className="empty-state">
              {canCreate ? "None yet. Create the first one below." : "None yet."}
            </p>
          ) : (
            <TableScroll label="Saved templates">
              <table className="table">
                <thead>
                  <tr>
                    <th scope="col">Name</th>
                    <th scope="col">Subject</th>
                    <th scope="col">Status</th>
                    <th scope="col">Updated</th>
                    <th scope="col">Manage</th>
                  </tr>
                </thead>
                <tbody>
                  {templates.map((template) => (
                    <tr key={template.id}>
                      <td>
                        <Link
                          aria-current={selected?.id === template.id ? "page" : undefined}
                          className="template-name"
                          href={`/app/templates?template=${template.id}#template-editor`}
                        >
                          {template.name}
                        </Link>
                      </td>
                      <td>{template.subject}</td>
                      <td>
                        <span
                          className={`pill ${template.status === "published" ? "pill-accent" : "pill-muted"}`}
                        >
                          {template.status}
                        </span>
                      </td>
                      <td>
                        <TableTime timeZone={session.user.timezone} value={template.updatedAt} />
                      </td>
                      <td>
                        <div className="table-manage-actions">
                          <Link
                            aria-label={`${canUpdate ? "Edit" : "Open"} ${template.name}`}
                            className="btn btn-compact"
                            href={`/app/templates?template=${template.id}#template-editor`}
                          >
                            {canUpdate ? "Edit" : "Open"}
                          </Link>
                          <Link
                            aria-label={`Preview ${template.name}`}
                            className="btn btn-compact"
                            href={`/app/templates/${template.id}/preview`}
                          >
                            Preview
                          </Link>
                          {canUpdate && template.status === "draft" ? (
                            <form action={publishTemplateAction}>
                              <input name="templateId" type="hidden" value={template.id} />
                              <input name="version" type="hidden" value={template.version} />
                              <ActionButton
                                aria-label={`Publish ${template.name}`}
                                className="btn btn-compact"
                              >
                                Publish
                              </ActionButton>
                            </form>
                          ) : null}
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </TableScroll>
          )}
        </div>
      ) : (
        <p className="empty-state">Your role cannot read templates.</p>
      )}

      <div className="card template-guide">
        <h2>Safe variables</h2>
        <p>
          Insert values with <code>{"{{reader.name}}"}</code>. PaperBoy supports
          dotted variables only—no helpers, executable expressions, sections,
          or unescaped triple braces. Values are escaped when inserted into
          HTML. Missing values render as empty text.
        </p>
      </div>

      {selected ? (
        <article
          className="card template-card"
          id="template-editor"
          // The editor holds the HTML in state, which must not carry over to
          // another template.
          key={selected.id}
        >
          <div className="template-heading">
            <div>
              <h2>{selected.name}</h2>
              <p className="template-meta">
                {selected.status === "published" ? "Published" : "Draft"} · {" "}
                Updated {formatDateTime(selected.updatedAt, session.user.timezone)}
                {` · created ${formatDateTime(
                  selected.createdAt,
                  session.user.timezone,
                )}`}
              </p>
            </div>
            <div className="template-heading-actions">
              <code>{selected.id}</code>
              {canUpdate && selected.status === "draft" ? (
                <form action={publishTemplateAction}>
                  <input name="templateId" type="hidden" value={selected.id} />
                  <input name="version" type="hidden" value={selected.version} />
                  <ActionButton className="btn btn-compact">
                    Publish saved version
                  </ActionButton>
                </form>
              ) : null}
              {canCreate ? (
                <form action={duplicateTemplateAction}>
                  <input name="templateId" type="hidden" value={selected.id} />
                  <ActionButton className="btn btn-compact">Duplicate</ActionButton>
                </form>
              ) : null}
              <Link
                className="btn btn-compact"
                href={`/app/templates/${selected.id}/preview`}
              >
                Preview
              </Link>
            </div>
          </div>

          {canUpdate ? (
            <form action={updateTemplateAction} className="template-form">
              <KeepFormInput id={`template-${selected.id}`} />
              <WarnUnsaved id={`template-${selected.id}`} />
              <input name="templateId" type="hidden" value={selected.id} />
              <input name="version" type="hidden" value={selected.version} />
              <div className="template-form-heading">
                <div className="field">
                  <label htmlFor={`template-name-${selected.id}`}>Name</label>
                  <input
                    defaultValue={selected.name}
                    id={`template-name-${selected.id}`}
                    maxLength={120}
                    name="name"
                    required
                    type="text"
                  />
                </div>
                <div className="field">
                  <label htmlFor={`template-subject-${selected.id}`}>
                    Subject
                  </label>
                  <input
                    defaultValue={selected.subject}
                    id={`template-subject-${selected.id}`}
                    maxLength={998}
                    name="subject"
                    required
                    type="text"
                  />
                </div>
              </div>
              <div className="field">
                <label htmlFor={`template-required-${selected.id}`}>
                  Required variables
                </label>
                <textarea
                  defaultValue={selected.requiredVariables.join("\n")}
                  id={`template-required-${selected.id}`}
                  maxLength={16_384}
                  name="requiredVariables"
                  rows={3}
                />
                <p className="field-help">
                  One referenced dotted path per line.
                </p>
              </div>
              <TemplateHtmlEditor
                defaultValue={selected.html ?? ""}
                id={`template-html-${selected.id}`}
              />
              <div className="field">
                <label htmlFor={`template-text-${selected.id}`}>
                  Plain text
                </label>
                <textarea
                  defaultValue={selected.text ?? ""}
                  id={`template-text-${selected.id}`}
                  maxLength={2 * 1024 * 1024}
                  name="text"
                  rows={5}
                />
              </div>
              {selected.status === "published" ? (
                <p className="field-help">
                  This template is published, so apps that send with it use what you save at once.
                  To work on it in private, duplicate it and bring the finished version back here.
                </p>
              ) : null}
              <ActionButton className="btn btn-primary">
                {selected.status === "published" ? "Save and use from now on" : "Save changes"}
              </ActionButton>
            </form>
        ) : (
          <div className="template-readonly">
            <h3>Subject</h3>
            <pre>{selected.subject}</pre>
            <h3>Required variables</h3>
            {selected.requiredVariables.length > 0 ? (
              <ul>
                {selected.requiredVariables.map((path) => (
                  <li key={path}>
                    <code>{path}</code>
                  </li>
                ))}
              </ul>
            ) : (
              <p>None. Every variable is optional.</p>
            )}
            {selected.html ? (
              <>
                <h3>HTML</h3>
                <pre>{selected.html}</pre>
              </>
            ) : null}
            {selected.text ? (
              <>
                <h3>Plain text</h3>
                <pre>{selected.text}</pre>
              </>
            ) : null}
          </div>
        )}

        {canDelete ? (
          <details className="template-delete">
            <summary>Delete template</summary>
            <form action={deleteTemplateAction}>
              <input name="templateId" type="hidden" value={selected.id} />
              <label className="confirmation-control">
                <input name="confirm" required type="checkbox" value="yes" />{" "}
                Permanently delete {selected.name}
              </label>
              <ActionButton className="btn btn-danger">
                Delete permanently
              </ActionButton>
            </form>
          </details>
        ) : null}
      </article>
      ) : (
        <div className="card" id="template-editor">
          <h2>Create template</h2>
          {canCreate ? (
            <form action={createTemplateAction} className="template-form">
              <PageOrganization id={organization.id} />
              <KeepFormInput id="template" />
              <WarnUnsaved id="template" />
              <div className="template-form-heading">
                <div className="field">
                  <label htmlFor="template-name">Name</label>
                  <input
                    id="template-name"
                    maxLength={120}
                    name="name"
                    placeholder="Welcome reader"
                    required
                    type="text"
                  />
                </div>
                <div className="field">
                  <label htmlFor="template-subject">Subject</label>
                  <input
                    id="template-subject"
                    maxLength={998}
                    name="subject"
                    placeholder="Welcome, {{reader.name}}"
                    required
                    type="text"
                  />
                </div>
              </div>
              <div className="field">
                <label htmlFor="template-required-variables">
                  Required variables
                </label>
                <textarea
                  id="template-required-variables"
                  maxLength={16_384}
                  name="requiredVariables"
                  placeholder={"reader.name\npublication.name"}
                  rows={3}
                />
                <p className="field-help">
                  One referenced dotted path per line. Other variables remain optional.
                </p>
              </div>
              <TemplateHtmlEditor
                id="template-html"
                placeholder="<p>Hello {{reader.name}}</p>"
              />
              <div className="field">
                <label htmlFor="template-text">Plain text</label>
                <textarea
                  id="template-text"
                  maxLength={2 * 1024 * 1024}
                  name="text"
                  placeholder="Hello {{reader.name}}"
                  rows={5}
                />
                <p className="field-help">Provide HTML, plain text, or both.</p>
              </div>
              <ActionButton className="btn btn-primary">
                Create template
              </ActionButton>
            </form>
          ) : (
            <p>Owners and admins create templates.</p>
          )}
        </div>
      )}
    </section>
  );
}
