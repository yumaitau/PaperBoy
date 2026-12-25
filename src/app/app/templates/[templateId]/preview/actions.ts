"use server";

import { AuthorizationError, can } from "@/lib/authorization";
import { requireOrganization } from "@/lib/session";
import { MAX_TEMPLATE_DATA_BYTES, TemplateError } from "@/lib/template-core";
import type { TemplatePreviewState } from "@/lib/template-preview-state";
import { previewStoredTemplate } from "@/lib/templates";

function previewErrorMessage(error: unknown): string {
  if (error instanceof AuthorizationError) {
    return "Your role does not allow template previews.";
  }

  if (error instanceof TemplateError) {
    if (error.code === "MEMBERSHIP_REQUIRED") {
      return "Your organisation membership is no longer available.";
    }

    if (error.code === "TEMPLATE_NOT_FOUND") {
      return "That template is no longer available.";
    }

    return error.issues[0]?.message ?? "Check the sample JSON.";
  }

  console.error("PaperBoy template preview failed.");
  return "The template preview could not be rendered.";
}

export async function previewTemplateAction(
  templateId: string,
  previousState: TemplatePreviewState,
  formData: FormData,
): Promise<TemplatePreviewState> {
  const { organization, session } = await requireOrganization();
  if (!can(organization.role, "templates.read")) {
    return { ...previousState, error: "Your role does not allow template previews." };
  }
  if (typeof templateId !== "string") {
    return { ...previousState, error: "That template is no longer available." };
  }
  const rawData = formData.get("data");

  if (typeof rawData !== "string") {
    return { ...previousState, error: "Provide sample JSON data." };
  }

  if (Buffer.byteLength(rawData, "utf8") > MAX_TEMPLATE_DATA_BYTES) {
    return {
      ...previousState,
      error: "Sample data must not exceed 256 KiB.",
    };
  }

  let data: unknown;

  try {
    data = JSON.parse(rawData);
  } catch {
    return { ...previousState, error: "Sample data must be valid JSON." };
  }

  try {
    const preview = await previewStoredTemplate({
      actorUserId: session.user.id,
      data,
      orgId: organization.id,
      templateId,
    });

    return { ...preview, error: null };
  } catch (error) {
    return { ...previousState, error: previewErrorMessage(error) };
  }
}
