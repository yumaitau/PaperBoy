"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { AuthorizationError, can } from "@/lib/authorization";
import { changedFields } from "@/lib/changed-fields";
import { firstIssue, safeConsoleSearchQuery } from "@/lib/console-flash";
import { CSV_NOT_UTF8 } from "@/lib/csv";
import { requireOrganization } from "@/lib/session";
import {
  MAX_SUPPRESSION_CSV_BYTES,
  SuppressionError,
  isSuppressionReason,
} from "@/lib/suppression-core";
import {
  createSuppression,
  deleteSuppression,
  importSuppressions,
  updateSuppression,
} from "@/lib/suppressions";

function suppressionErrorMessage(error: unknown): string {
  if (error instanceof AuthorizationError) {
    return "Your role does not allow that suppression change.";
  }

  if (error instanceof SuppressionError) {
    switch (error.code) {
      case "SUPPRESSION_EXISTS":
        return "That email address is already suppressed in this organisation.";
      case "CSV_TOO_LARGE":
        return "CSV files must not exceed 1 MiB.";
      case "CSV_TOO_MANY_ROWS":
        return "CSV files must not exceed 5,000 data rows.";
      case "MEMBERSHIP_REQUIRED":
        return "Your organisation membership is no longer available.";
      case "VALIDATION_ERROR":
        return firstIssue(error.issues, "Check the suppression input.");
      default:
        return "That suppression action is no longer available.";
    }
  }

  console.error("PaperBoy console suppression action failed.");
  return "That suppression action could not be completed. Try again.";
}

/** The page, with the search a row was found by, so that saving it does not lose that. */
function suppressionsUrl(result: Record<string, string>, formData?: FormData): string {
  const query = formData ? safeConsoleSearchQuery(formString(formData, "filterQuery"), 254) : "";
  const reason = formData ? formString(formData, "filterReason") : "";
  return `/app/suppressions?${new URLSearchParams({
    ...(query ? { query } : {}),
    ...(isSuppressionReason(reason) ? { reason } : {}),
    ...result,
  })}`;
}

function errorRedirect(error: unknown, formData?: FormData): never {
  redirect(suppressionsUrl({ error: suppressionErrorMessage(error) }, formData));
}

function formString(formData: FormData, key: string): string {
  const value = formData.get(key);
  return typeof value === "string" ? value : "";
}

function suppressionPayload(formData: FormData) {
  return {
    email: formData.get("email"),
    reason: formData.get("reason"),
  };
}

export async function createSuppressionAction(formData: FormData) {
  const { organization, session } = await requireOrganization(formData);

  try {
    await createSuppression({
      actorUserId: session.user.id,
      orgId: organization.id,
      payload: suppressionPayload(formData),
    });
  } catch (error) {
    errorRedirect(error);
  }

  revalidatePath("/app/suppressions");
  revalidatePath("/app/audiences");
  redirect("/app/suppressions?saved=created");
}

export async function updateSuppressionAction(formData: FormData) {
  const { organization, session } = await requireOrganization();
  const payload = changedFields(formData, ["email", "reason"]);
  if (!payload) redirect(suppressionsUrl({ saved: "unchanged" }, formData));

  try {
    await updateSuppression({
      actorUserId: session.user.id,
      orgId: organization.id,
      payload,
      suppressionId: formString(formData, "suppressionId"),
    });
  } catch (error) {
    errorRedirect(error, formData);
  }

  revalidatePath("/app/suppressions");
  revalidatePath("/app/audiences");
  redirect(suppressionsUrl({ saved: "updated" }, formData));
}

export async function deleteSuppressionAction(formData: FormData) {
  const { organization, session } = await requireOrganization();

  if (!can(organization.role, "suppressions.delete")) {
    errorRedirect(new AuthorizationError("suppressions.delete"));
  }

  if (formData.get("confirm") !== "yes") {
    redirect(
      suppressionsUrl({ error: "Confirm that this address may receive future mail." }, formData),
    );
  }

  try {
    await deleteSuppression({
      actorUserId: session.user.id,
      orgId: organization.id,
      suppressionId: formString(formData, "suppressionId"),
    });
  } catch (error) {
    errorRedirect(error, formData);
  }

  revalidatePath("/app/suppressions");
  redirect(suppressionsUrl({ saved: "deleted" }, formData));
}

export async function importSuppressionsAction(formData: FormData) {
  const { organization, session } = await requireOrganization(formData);
  if (!can(organization.role, "suppressions.manage")) {
    errorRedirect(new AuthorizationError("suppressions.manage"));
  }
  const upload = formData.get("csv");
  let result: Awaited<ReturnType<typeof importSuppressions>>;

  try {
    if (!(upload instanceof File) || upload.size === 0) {
      throw new SuppressionError("VALIDATION_ERROR", [
        { field: "csv", message: "Choose a non-empty CSV file." },
      ]);
    }

    if (upload.size > MAX_SUPPRESSION_CSV_BYTES) {
      throw new SuppressionError("CSV_TOO_LARGE");
    }

    const buffer = await upload.arrayBuffer();
    if (buffer.byteLength > MAX_SUPPRESSION_CSV_BYTES) {
      throw new SuppressionError("CSV_TOO_LARGE");
    }

    let csv: string;
    try {
      csv = new TextDecoder("utf-8", { fatal: true }).decode(buffer);
    } catch {
      throw new SuppressionError("VALIDATION_ERROR", [
        { field: "csv", message: CSV_NOT_UTF8 },
      ]);
    }

    result = await importSuppressions({
      actorUserId: session.user.id,
      csv,
      orgId: organization.id,
    });
  } catch (error) {
    errorRedirect(error);
  }

  revalidatePath("/app/suppressions");
  revalidatePath("/app/audiences");
  redirect(
    `/app/suppressions?saved=imported&created=${result.created}&updated=${result.updated}&unchanged=${result.unchanged}`,
  );
}
