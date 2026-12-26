"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { AuthorizationError, can } from "@/lib/authorization";
import { firstIssue } from "@/lib/console-flash";
import { CSV_NOT_UTF8 } from "@/lib/csv";
import { requireOrganization } from "@/lib/session";
import {
  MAX_SUPPRESSION_CSV_BYTES,
  SuppressionError,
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

function errorRedirect(error: unknown): never {
  redirect(
    `/app/suppressions?error=${encodeURIComponent(
      suppressionErrorMessage(error),
    )}`,
  );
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
  const { organization, session } = await requireOrganization();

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

  try {
    await updateSuppression({
      actorUserId: session.user.id,
      orgId: organization.id,
      payload: suppressionPayload(formData),
      suppressionId: formString(formData, "suppressionId"),
    });
  } catch (error) {
    errorRedirect(error);
  }

  revalidatePath("/app/suppressions");
  revalidatePath("/app/audiences");
  redirect("/app/suppressions?saved=updated");
}

export async function deleteSuppressionAction(formData: FormData) {
  const { organization, session } = await requireOrganization();

  if (!can(organization.role, "suppressions.delete")) {
    errorRedirect(new AuthorizationError("suppressions.delete"));
  }

  if (formData.get("confirm") !== "yes") {
    redirect(
      "/app/suppressions?error=Confirm%20that%20this%20address%20may%20receive%20future%20mail.",
    );
  }

  try {
    await deleteSuppression({
      actorUserId: session.user.id,
      orgId: organization.id,
      suppressionId: formString(formData, "suppressionId"),
    });
  } catch (error) {
    errorRedirect(error);
  }

  revalidatePath("/app/suppressions");
  redirect("/app/suppressions?saved=deleted");
}

export async function importSuppressionsAction(formData: FormData) {
  const { organization, session } = await requireOrganization();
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
