"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { ApiKeyError, createApiKey, deleteApiKey, revokeApiKey } from "@/lib/api-keys";
import { isApiKeyEnvironment } from "@/lib/api-key-crypto";
import { isApiKeyTtl, apiKeyExpiryForTtl } from "@/lib/api-key-ttl";
import { AuthorizationError, can } from "@/lib/authorization";
import { requireOrganization } from "@/lib/session";
import { cancelEmailsOfRevokedKey } from "@/lib/waiting-emails";

export type CreateApiKeyState = {
  display: string | null;
  error: string | null;
  rawKey: string | null;
};

function apiKeyErrorMessage(error: unknown): string {
  if (error instanceof AuthorizationError) {
    return "Your role does not allow API key changes.";
  }

  if (error instanceof ApiKeyError) {
    if (error.code === "MEMBERSHIP_REQUIRED") {
      return "Your organisation membership is no longer available.";
    }

    if (error.code === "INVALID_NAME") {
      return "Enter a key name between 1 and 80 characters.";
    }

    if (error.code === "KEY_NOT_REVOKED") {
      return "Revoke this API key before deleting it.";
    }

    if (error.code === "KEY_IN_USE") {
      return "Cancel broadcasts sent with this API key before deleting it.";
    }

    if (error.code === "INVALID_EXPIRY") {
      return "Choose an expiry in the future, or no expiry.";
    }

    return "That API key action is no longer available.";
  }

  console.error("PaperBoy console API key action failed.");
  return "That API key action could not be completed. Try again.";
}

function formString(formData: FormData, key: string): string {
  const value = formData.get(key);
  return typeof value === "string" ? value : "";
}

export async function createApiKeyAction(
  _previousState: CreateApiKeyState,
  formData: FormData,
): Promise<CreateApiKeyState> {
  const { organization, session } = await requireOrganization(formData);
  if (!can(organization.role, "apiKeys.create")) {
    return {
      display: null,
      error: "Your role does not allow API key changes.",
      rawKey: null,
    };
  }
  const rawTtl = formData.get("ttl");
  const ttl = rawTtl === null || rawTtl === "" ? "never" : rawTtl;

  if (!isApiKeyTtl(ttl)) {
    return { display: null, error: "Choose an expiry from the list.", rawKey: null };
  }

  const environment = formData.get("environment") ?? "live";
  if (!isApiKeyEnvironment(environment)) {
    return { display: null, error: "Choose a live or a test key.", rawKey: null };
  }

  try {
    const key = await createApiKey({
      actorUserId: session.user.id,
      environment,
      expiresAt: apiKeyExpiryForTtl(ttl, new Date()),
      name: formData.get("name"),
      orgId: organization.id,
    });

    revalidatePath("/app/api-keys");

    return {
      display: key.display,
      error: null,
      rawKey: key.rawKey,
    };
  } catch (error) {
    return {
      display: null,
      error: apiKeyErrorMessage(error),
      rawKey: null,
    };
  }
}

export async function revokeApiKeyAction(formData: FormData) {
  const { organization, session } = await requireOrganization();

  try {
    await revokeApiKey({
      actorUserId: session.user.id,
      apiKeyId: formString(formData, "apiKeyId"),
      orgId: organization.id,
    });
  } catch (error) {
    redirect(
      `/app/api-keys?error=${encodeURIComponent(apiKeyErrorMessage(error))}`,
    );
  }

  revalidatePath("/app/api-keys");
  redirect("/app/api-keys?saved=revoked");
}

export async function cancelKeyEmailsAction(formData: FormData) {
  const { organization, session } = await requireOrganization();
  let cancelled: number;

  try {
    cancelled = await cancelEmailsOfRevokedKey({
      actorUserId: session.user.id,
      apiKeyId: formString(formData, "apiKeyId"),
      orgId: organization.id,
    });
  } catch (error) {
    redirect(
      `/app/api-keys?error=${encodeURIComponent(apiKeyErrorMessage(error))}`,
    );
  }

  revalidatePath("/app/api-keys");
  revalidatePath("/app/logs");
  redirect(`/app/api-keys?saved=emails-cancelled&cancelled=${cancelled}`);
}

export async function deleteApiKeyAction(formData: FormData) {
  const { organization, session } = await requireOrganization();

  try {
    await deleteApiKey({
      actorUserId: session.user.id,
      apiKeyId: formString(formData, "apiKeyId"),
      orgId: organization.id,
    });
  } catch (error) {
    redirect(
      `/app/api-keys?error=${encodeURIComponent(apiKeyErrorMessage(error))}`,
    );
  }

  revalidatePath("/app/api-keys");
  redirect("/app/api-keys?saved=deleted");
}
