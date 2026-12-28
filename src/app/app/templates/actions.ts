"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { AuthorizationError, can } from "@/lib/authorization";
import { requireOrganization } from "@/lib/session";
import { TemplateError } from "@/lib/template-core";
import {
  createTemplate,
  deleteTemplate,
  duplicateTemplate,
  publishTemplate,
  updateTemplate,
} from "@/lib/templates";

function templateErrorMessage(error: unknown): string {
  if (error instanceof AuthorizationError) {
    return "Your role does not allow that template change.";
  }

  if (error instanceof TemplateError) {
    if (error.code === "MEMBERSHIP_REQUIRED") {
      return "Your organisation membership is no longer available.";
    }

    if (error.code === "TEMPLATE_CHANGED") {
      return "Somebody has saved this template since you opened it. What you typed is still here, but saving it again replaces their version. To see theirs, open the template in another tab.";
    }
    if (error.code === "TEMPLATE_EXISTS") {
      return "A template with that name already exists in this organisation.";
    }

    if (error.code === "VALIDATION_ERROR") {
      return error.issues[0]?.message ?? "Check the template fields.";
    }

    return "That template action is no longer available.";
  }

  console.error("PaperBoy console template action failed.");
  return "That template action could not be completed. Try again.";
}

/** Back to the page, with the template that was being edited still open. */
function templatesUrl(params: Record<string, string>): string {
  return `/app/templates?${Object.entries(params)
    .filter(([, value]) => value)
    .map(([name, value]) => `${name}=${encodeURIComponent(value)}`)
    .join("&")}`;
}

function errorRedirect(error: unknown, template = ""): never {
  redirect(templatesUrl({ error: templateErrorMessage(error), template }));
}

function formString(formData: FormData, key: string): string {
  const value = formData.get(key);
  return typeof value === "string" ? value : "";
}

const MAX_REQUIRED_VARIABLES_SCAN = 101;
const MAX_REQUIRED_VARIABLES_RAW_CHARS = 16_384;
const MAX_REQUIRED_VARIABLES_LINES = 500;

function parseRequiredVariablesText(raw: string): string[] {
  const requiredVariables: string[] = [];
  if (raw.length === 0) return requiredVariables;
  if (raw.length > MAX_REQUIRED_VARIABLES_RAW_CHARS) {
    throw new TemplateError("VALIDATION_ERROR", [
      {
        field: "required_variables",
        message: "List at most 100 required variables.",
      },
    ]);
  }
  let start = 0;
  let scannedLines = 0;
  while (start <= raw.length && requiredVariables.length < MAX_REQUIRED_VARIABLES_SCAN) {
    scannedLines += 1;
    if (scannedLines > MAX_REQUIRED_VARIABLES_LINES) {
      throw new TemplateError("VALIDATION_ERROR", [
        {
          field: "required_variables",
          message: "List at most 100 required variables.",
        },
      ]);
    }
    const next = raw.indexOf("\n", start);
    const end = next === -1 ? raw.length : next;
    const trimmed = raw
      .slice(start, end > start && raw[end - 1] === "\r" ? end - 1 : end)
      .trim();
    if (trimmed) {
      requiredVariables.push(trimmed);
    }
    if (next === -1) break;
    start = next + 1;
  }
  return requiredVariables;
}

function templatePayload(formData: FormData) {
  const html = formString(formData, "html");
  const requiredVariables = parseRequiredVariablesText(
    formString(formData, "requiredVariables"),
  );
  const text = formString(formData, "text");

  return {
    html: html.length > 0 ? html : null,
    name: formData.get("name"),
    required_variables: requiredVariables,
    subject: formData.get("subject"),
    text: text.length > 0 ? text : null,
  };
}

export async function createTemplateAction(formData: FormData) {
  const { organization, session } = await requireOrganization(formData);
  if (!can(organization.role, "templates.create")) {
    errorRedirect(new AuthorizationError("templates.create"));
  }

  try {
    await createTemplate({
      actorUserId: session.user.id,
      orgId: organization.id,
      payload: templatePayload(formData),
    });
  } catch (error) {
    errorRedirect(error);
  }

  revalidatePath("/app/templates");
  redirect("/app/templates?saved=created");
}

export async function updateTemplateAction(formData: FormData) {
  const { organization, session } = await requireOrganization();
  if (!can(organization.role, "templates.update")) {
    errorRedirect(new AuthorizationError("templates.update"));
  }

  const templateId = formString(formData, "templateId");

  try {
    const version = Number(formString(formData, "version"));
    await updateTemplate({
      actorUserId: session.user.id,
      ...(version > 0 ? { expectedVersion: version } : {}),
      orgId: organization.id,
      payload: templatePayload(formData),
      templateId,
    });
  } catch (error) {
    errorRedirect(error, templateId);
  }

  revalidatePath("/app/templates");
  revalidatePath("/app/broadcasts");
  redirect(templatesUrl({ saved: "updated", template: templateId }));
}

export async function deleteTemplateAction(formData: FormData) {
  const { organization, session } = await requireOrganization();

  if (!can(organization.role, "templates.delete")) {
    errorRedirect(new AuthorizationError("templates.delete"));
  }

  if (formData.get("confirm") !== "yes") {
    redirect(
      "/app/templates?error=Confirm%20the%20template%20deletion%20first.",
    );
  }

  try {
    await deleteTemplate({
      actorUserId: session.user.id,
      orgId: organization.id,
      templateId: formString(formData, "templateId"),
    });
  } catch (error) {
    errorRedirect(error);
  }

  revalidatePath("/app/templates");
  revalidatePath("/app/broadcasts");
  redirect("/app/templates?saved=deleted");
}

/** Open a draft with the saved content of a template, to change it in private. */
export async function duplicateTemplateAction(formData: FormData) {
  const { organization, session } = await requireOrganization();
  const templateId = formString(formData, "templateId");
  let copyId: string;

  try {
    const copy = await duplicateTemplate({
      actorUserId: session.user.id,
      orgId: organization.id,
      templateId,
    });
    copyId = copy.id;
  } catch (error) {
    errorRedirect(error, templateId);
  }

  revalidatePath("/app/templates");
  redirect(templatesUrl({ saved: "duplicated", template: copyId }));
}

export async function publishTemplateAction(formData: FormData) {
  const { organization, session } = await requireOrganization();
  if (!can(organization.role, "templates.update")) {
    errorRedirect(new AuthorizationError("templates.update"));
  }
  const templateId = formString(formData, "templateId");
  try {
    const version = Number(formString(formData, "version"));
    await publishTemplate({
      actorUserId: session.user.id,
      ...(version > 0 ? { expectedVersion: version } : {}),
      orgId: organization.id,
      templateId,
    });
  } catch (error) {
    if (error instanceof TemplateError && error.code === "TEMPLATE_CHANGED") {
      redirect(
        templatesUrl({
          error: "Somebody has saved this template since you opened the page, so it was not published. Look at their version below, then publish it.",
          template: templateId,
        }),
      );
    }
    errorRedirect(error);
  }
  revalidatePath("/app/templates");
  revalidatePath("/app/broadcasts");
  redirect("/app/templates?saved=published");
}
