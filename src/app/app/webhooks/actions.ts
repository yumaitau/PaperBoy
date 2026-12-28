"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { AuthorizationError } from "@/lib/authorization";
import { requireOrganization } from "@/lib/session";
import { WebhookError } from "@/lib/webhook-core";
import {
  createWebhook,
  deleteWebhook,
  replaceWebhookSecret,
  replayFailedWebhookEvents,
  replayWebhookEvent,
  updateWebhook,
} from "@/lib/webhooks";

export type AddWebhookState = {
  error: string | null;
  signingSecret: string | null;
  /** The address asked for. A refused one goes back in the form. */
  url: string;
};

function webhookErrorMessage(error: unknown): string {
  if (error instanceof AuthorizationError) {
    return "Your role does not allow webhook changes.";
  }
  if (error instanceof WebhookError) {
    switch (error.code) {
      case "INVALID_INPUT":
      case "INVALID_URL":
        return "Enter a public HTTPS address without a username, password, or # fragment.";
      case "MEMBERSHIP_REQUIRED":
        return "Your organisation membership is no longer available.";
      case "ENDPOINT_DISABLED":
        return "Turn the endpoint on before sending to it again.";
      case "EVENT_IN_PROGRESS":
        return "That event is being sent now. Try again in a moment.";
      case "CONFIGURATION_INVALID":
      case "SECRET_UNAVAILABLE":
        return "Signing secrets cannot be stored. Ask the operator to check PAPERBOY_WEBHOOK_ENCRYPTION_KEY.";
      default:
        return "That webhook or event is no longer available.";
    }
  }
  console.error("PaperBoy console webhook action failed.");
  return "That webhook action could not be completed. Try again.";
}

function formString(formData: FormData, key: string): string {
  const value = formData.get(key);
  return typeof value === "string" ? value : "";
}

export async function addWebhookAction(
  _previousState: AddWebhookState,
  formData: FormData,
): Promise<AddWebhookState> {
  const { organization, session } = await requireOrganization(formData);
  const url = formString(formData, "url");
  try {
    const { endpoint, signingSecret } = await createWebhook({
      actorUserId: session.user.id,
      orgId: organization.id,
      payload: { url },
    });
    revalidatePath("/app/webhooks");
    return { error: null, signingSecret, url: endpoint.url };
  } catch (error) {
    return { error: webhookErrorMessage(error), signingSecret: null, url };
  }
}

export type ChangeAddressState = {
  error: string | null;
  saved: boolean;
  /** The address asked for. A refused one goes back in the form. */
  url: string;
};

export async function changeAddressAction(
  _previousState: ChangeAddressState,
  formData: FormData,
): Promise<ChangeAddressState> {
  const { organization, session } = await requireOrganization();
  const url = formString(formData, "url");
  try {
    const { endpoint } = await updateWebhook({
      actorUserId: session.user.id,
      orgId: organization.id,
      payload: { url },
      webhookId: formString(formData, "webhookId"),
    });
    revalidatePath("/app/webhooks");
    return { error: null, saved: true, url: endpoint.url };
  } catch (error) {
    return { error: webhookErrorMessage(error), saved: false, url };
  }
}

export type ReplaceSecretState = { error: string | null; signingSecret: string | null };

export async function replaceSecretAction(
  _previousState: ReplaceSecretState,
  formData: FormData,
): Promise<ReplaceSecretState> {
  const { organization, session } = await requireOrganization();
  if (formData.get("confirm") !== "yes") {
    return { error: "Confirm that your receiver will get the new secret.", signingSecret: null };
  }
  try {
    const { signingSecret } = await replaceWebhookSecret({
      actorUserId: session.user.id,
      orgId: organization.id,
      webhookId: formString(formData, "webhookId"),
    });
    return { error: null, signingSecret };
  } catch (error) {
    return { error: webhookErrorMessage(error), signingSecret: null };
  }
}

/** Run one change, then return to the endpoint it was made on. */
async function change(
  formData: FormData,
  saved: "deleted" | "off" | "on" | "replayed" | "replayed-all",
  apply: (
    input: { actorUserId: string; orgId: string; webhookId: string },
    query: URLSearchParams,
  ) => Promise<unknown>,
): Promise<never> {
  const { organization, session } = await requireOrganization();
  const webhookId = formString(formData, "webhookId");
  const query = new URLSearchParams(saved === "deleted" ? {} : { webhook: webhookId });
  if (formString(formData, "show") === "problems") query.set("show", "problems");
  try {
    await apply({ actorUserId: session.user.id, orgId: organization.id, webhookId }, query);
    query.set("saved", saved);
  } catch (error) {
    query.set("error", webhookErrorMessage(error));
  }
  revalidatePath("/app/webhooks");
  redirect(`/app/webhooks?${query}`);
}

export async function setWebhookEnabledAction(formData: FormData) {
  const enabled = formString(formData, "enabled") === "yes";
  return change(formData, enabled ? "on" : "off", (input) =>
    updateWebhook({ ...input, payload: { enabled } }),
  );
}

export async function deleteWebhookAction(formData: FormData) {
  return change(formData, "deleted", deleteWebhook);
}

export async function replayWebhookEventAction(formData: FormData) {
  return change(formData, "replayed", (input) =>
    replayWebhookEvent({ ...input, eventId: formString(formData, "eventId") }),
  );
}

export async function replayFailedWebhookEventsAction(formData: FormData) {
  return change(formData, "replayed-all", async (input, query) => {
    const { remaining, replayed } = await replayFailedWebhookEvents(input);
    query.set("sent", String(replayed));
    query.set("left", String(remaining));
  });
}
