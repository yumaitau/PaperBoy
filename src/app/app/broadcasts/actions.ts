"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { AuthorizationError, can } from "@/lib/authorization";
import { AudienceError } from "@/lib/audience-core";
import { BroadcastError } from "@/lib/broadcast-core";
import { resendFailedBroadcastEmails } from "@/lib/broadcast-resend";
import {
  queueBroadcastTestEmail,
  type BroadcastTestSendState,
} from "@/lib/broadcast-test-send";
import {
  cancelBroadcast,
  deleteBroadcast,
  createBroadcast,
  getBroadcast,
  pauseBroadcast,
  resumeBroadcast,
  takeOverBroadcast,
  updateScheduledBroadcast,
} from "@/lib/broadcasts";
import { requireConsoleSendPermission } from "@/lib/console-send";
import { DomainError } from "@/lib/domains";
import { EmailError } from "@/lib/email-core";
import { OpenTrackingConfigurationError } from "@/lib/open-tracking-core";
import {
  OutboundProviderConfigurationError,
  providerConfigurationErrorMessage,
} from "@/lib/outbound-provider-configuration";
import {
  parseNaturalLanguageSchedule,
  scheduleReference,
} from "@/lib/natural-language-schedule";
import {
  RateLimitConfigurationError,
  RateLimitError,
} from "@/lib/rate-limit-core";
import { queueEmail } from "@/lib/messages";
import { requireOrganization } from "@/lib/session";
import { TemplateError } from "@/lib/template-core";
import { parseLocalDateTime } from "@/lib/time";
import { UnsubscribeConfigurationError } from "@/lib/unsubscribe-core";

function errorCode(error: unknown): string {
  if (error instanceof AuthorizationError) {
    return "forbidden";
  }

  if (error instanceof AudienceError) {
    if (error.code === "MEMBERSHIP_REQUIRED") {
      return "forbidden";
    }
    return error.code === "AUDIENCE_EMPTY" ? "audience-empty" : "audience-not-found";
  }

  if (error instanceof TemplateError) {
    if (error.code === "MEMBERSHIP_REQUIRED") {
      return "forbidden";
    }
    if (error.code === "TEMPLATE_NOT_FOUND") {
      return "template-not-found";
    }
    if (error.code === "TEMPLATE_NOT_PUBLISHED") {
      return "template-not-published";
    }
    return "validation";
  }

  if (error instanceof DomainError || error instanceof OutboundProviderConfigurationError) {
    return "sender-not-ready";
  }

  if (error instanceof UnsubscribeConfigurationError) {
    return "unsubscribe-unavailable";
  }

  if (error instanceof BroadcastError) {
    if (error.code === "BROADCAST_NOT_FOUND") {
      return "not-found";
    }

    if (error.code === "IDEMPOTENCY_CONFLICT") {
      return "already-created";
    }

    if (error.code === "INVALID_TRANSITION") {
      return "invalid-transition";
    }

    if (error.issues.some(({ field }) => field === "version")) {
      return "changed-elsewhere";
    }

    if (error.issues.some(({ field }) => field === "variables")) {
      return "template-variables";
    }

    return error.code === "VALIDATION_ERROR" ? "validation" : "forbidden";
  }

  console.error("PaperBoy console broadcast action failed.");
  return "unexpected";
}

function formString(formData: FormData, key: string): string {
  const value = formData.get(key);
  return typeof value === "string" ? value : "";
}

export async function createBroadcastAction(formData: FormData) {
  const { organization, session } = await requireOrganization(formData);
  if (!can(organization.role, "broadcasts.create")) {
    redirect("/app/broadcasts?error=forbidden");
  }
  if (formData.get("consentConfirmed") !== "yes") {
    redirect("/app/broadcasts?error=consent-required");
  }

  const delivery = formData.get("delivery");
  let scheduledFor: Date | null = null;
  if (delivery === "scheduled") {
    scheduledFor = parseLocalDateTime(
      formData.get("scheduledLocal"),
      session.user.timezone,
    );
    if (!scheduledFor) redirect("/app/broadcasts?error=invalid-schedule");
  } else if (delivery !== "now") {
    redirect("/app/broadcasts?error=invalid-schedule");
  } else if (formString(formData, "scheduledLocal")) {
    // It cannot be taken back once it goes out, so ask.
    redirect("/app/broadcasts?error=now-or-later");
  }

  const started = Date.now();
  let already: boolean;
  try {
    const { createdAt } = await createBroadcast({
      // After a lost answer people send it again, and must not get two broadcasts.
      idempotencyKey: formString(formData, "attempt") || null,
      payload: {
        audience_id: formData.get("audienceId"),
        from: formData.get("from"),
        name: formData.get("name"),
        ...(scheduledFor ? { scheduled_for: scheduledFor.toISOString() } : {}),
        template_id: formData.get("templateId"),
      },
      principal: {
        actorUserId: session.user.id,
        apiKeyId: null,
        environment: "live",
        orgId: organization.id,
        scopes: null,
      },
      refuseBlankVariables: true,
    });
    // It is as it was then. A new time or a corrected template has not reached it.
    already = createdAt.getTime() < started;
  } catch (error) {
    redirect(`/app/broadcasts?error=${errorCode(error)}`);
  }

  revalidatePath("/app");
  revalidatePath("/app/broadcasts");
  redirect(`/app/broadcasts?success=${already ? "found" : scheduledFor ? "scheduled" : "created"}`);
}

async function control(
  broadcastId: string,
  operation: "cancel" | "delete" | "pause" | "resume",
  actor?: { actorUserId: string; orgId: string },
): Promise<never> {
  const context = actor ?? (await (async () => {
    const { organization, session } = await requireOrganization();
    return { actorUserId: session.user.id, orgId: organization.id };
  })());
  const input = {
    actorUserId: context.actorUserId,
    broadcastId,
    orgId: context.orgId,
  };

  try {
    if (operation === "cancel") {
      await cancelBroadcast(input);
    } else if (operation === "delete") {
      await deleteBroadcast(input);
    } else if (operation === "pause") {
      await pauseBroadcast(input);
    } else {
      await resumeBroadcast(input);
    }
  } catch (error) {
    redirect(`/app/broadcasts?error=${errorCode(error)}`);
  }

  revalidatePath("/app");
  revalidatePath("/app/broadcasts");
  redirect(`/app/broadcasts?success=${operation}`);
}

export async function pauseBroadcastAction(formData: FormData) {
  return control(formString(formData, "broadcastId"), "pause");
}

export async function resumeBroadcastAction(formData: FormData) {
  return control(formString(formData, "broadcastId"), "resume");
}

export async function cancelBroadcastAction(formData: FormData) {
  return control(formString(formData, "broadcastId"), "cancel");
}

export async function deleteBroadcastAction(formData: FormData) {
  const { organization, session } = await requireOrganization();
  if (!can(organization.role, "broadcasts.delete")) {
    redirect("/app/broadcasts?error=forbidden");
  }
  if (formData.get("confirm") !== "yes") {
    redirect("/app/broadcasts?error=confirm-delete");
  }
  return control(formString(formData, "broadcastId"), "delete", {
    actorUserId: session.user.id,
    orgId: organization.id,
  });
}

/** Send under one's own account what a revoked key or a former member had planned. */
export async function takeOverBroadcastAction(formData: FormData) {
  const { organization, session } = await requireOrganization();
  try {
    await takeOverBroadcast({
      actorUserId: session.user.id,
      broadcastId: formString(formData, "broadcastId"),
      orgId: organization.id,
    });
  } catch (error) {
    redirect(`/app/broadcasts?error=${errorCode(error)}`);
  }

  revalidatePath("/app/broadcasts");
  redirect("/app/broadcasts?success=taken-over");
}

/** Send again what failed because of the provider, not because of the email. */
export async function resendBroadcastEmailsAction(formData: FormData) {
  const { organization, session } = await requireOrganization();
  let sent: number;
  try {
    sent = await resendFailedBroadcastEmails({
      actorUserId: session.user.id,
      broadcastId: formString(formData, "broadcastId"),
      orgId: organization.id,
    });
  } catch (error) {
    redirect(`/app/broadcasts?error=${errorCode(error)}`);
  }

  revalidatePath("/app/broadcasts");
  revalidatePath("/app/logs");
  redirect(`/app/broadcasts?success=${sent > 0 ? "sent-again" : "none-to-send-again"}`);
}

/** Plan a broadcast again for everybody who is in its audience now. */
export async function refreshBroadcastAudienceAction(formData: FormData) {
  const { organization, session } = await requireOrganization();
  if (!can(organization.role, "broadcasts.control")) {
    redirect("/app/broadcasts?error=forbidden");
  }
  const version = Number(formData.get("version"));
  try {
    await updateScheduledBroadcast({
      actorUserId: session.user.id,
      broadcastId: formString(formData, "broadcastId"),
      ...(version > 0 ? { expectedUpdatedAt: version } : {}),
      orgId: organization.id,
      payload: { audience_id: formString(formData, "audienceId") },
    });
  } catch (error) {
    redirect(`/app/broadcasts?error=${errorCode(error)}`);
  }

  revalidatePath("/app/broadcasts");
  redirect("/app/broadcasts?success=audience");
}

export async function updateBroadcastAction(formData: FormData) {
  const { organization, session } = await requireOrganization();
  if (!can(organization.role, "broadcasts.control")) {
    redirect("/app/broadcasts?error=forbidden");
  }
  const rawBroadcastId = formData.get("broadcastId");
  const broadcastId = typeof rawBroadcastId === "string" ? rawBroadcastId : "";
  if (
    !broadcastId ||
    broadcastId.length > 128 ||
    broadcastId === "." ||
    broadcastId === ".." ||
    /[/\\]/.test(broadcastId) ||
    /[\u0000-\u001f\u007f]/.test(broadcastId) ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
      broadcastId,
    )
  ) {
    redirect("/app/broadcasts?error=not-found");
  }
  const audienceId = formData.get("audienceId");
  const schedule = parseNaturalLanguageSchedule(
    formData.get("scheduleText"),
    scheduleReference(formData.get("scheduleReference")),
    session.user.timezone,
  );

  const version = Number(formData.get("version"));
  try {
    await updateScheduledBroadcast({
      actorUserId: session.user.id,
      broadcastId,
      ...(version > 0 ? { expectedUpdatedAt: version } : {}),
      orgId: organization.id,
      payload: {
        ...(typeof audienceId === "string" && audienceId ? { audience_id: audienceId } : {}),
        from: formData.get("from"),
        ...(typeof formData.get("html") === "string"
          ? { html: formData.get("html") }
          : {}),
        // Refused like any other field, after the check for somebody else's change.
        scheduled_for: schedule.date?.toISOString() ?? null,
        subject: formData.get("subject"),
      },
      refuseBlankVariables: true,
    });
  } catch (error) {
    const code = errorCode(error);
    redirect(
      `/app/broadcasts/${encodeURIComponent(broadcastId)}/preview?error=${
        code === "validation" && !schedule.date ? "invalid-schedule" : code
      }`,
    );
  }

  revalidatePath("/app/broadcasts");
  revalidatePath(`/app/broadcasts/${broadcastId}/preview`);
  redirect(
    `/app/broadcasts/${encodeURIComponent(broadcastId)}/preview?success=updated`,
  );
}

function testSendErrorMessage(error: unknown): string {
  if (error instanceof AuthorizationError) {
    return "Your role does not allow live test sends.";
  }

  if (error instanceof DomainError) {
    if (error.code === "MEMBERSHIP_REQUIRED") {
      return "Your organisation membership is no longer available.";
    }
    if (error.code === "DOMAIN_NOT_FOUND") {
      return "The broadcast from-address domain is not in this organisation.";
    }
    if (error.code === "DOMAIN_NOT_VERIFIED") {
      return "The broadcast from-address domain is not ready for live sending.";
    }
    return "The broadcast from-address is not valid for live sending.";
  }

  if (error instanceof EmailError) {
    if (error.code === "RECIPIENT_SUPPRESSED") {
      return "That recipient is on the organisation's suppression list.";
    }
    return error.issues[0]?.message ?? "Check the recipient and message fields.";
  }

  if (error instanceof BroadcastError) {
    if (error.code === "MEMBERSHIP_REQUIRED") {
      return "Your organisation membership is no longer available.";
    }
    return error.code === "BROADCAST_NOT_FOUND"
      ? "No broadcast with that ID exists in this organisation."
      : error.issues[0]?.message ?? "This broadcast cannot be tested.";
  }

  if (error instanceof TemplateError) {
    if (error.code === "MEMBERSHIP_REQUIRED") {
      return "Your organisation membership is no longer available.";
    }
    return (
      error.issues[0]?.message ??
      "Broadcast HTML could not be rendered for this test."
    );
  }

  if (error instanceof RateLimitError) {
    return `The live send limit has been reached. Try again in ${error.retryAfterSeconds} seconds.`;
  }

  if (error instanceof RateLimitConfigurationError) {
    return "The operator must correct the live and test rate-limit configuration.";
  }

  if (error instanceof OpenTrackingConfigurationError) {
    return "The operator must configure the public URL and open-tracking signing key.";
  }

  if (error instanceof OutboundProviderConfigurationError) {
    return providerConfigurationErrorMessage(error);
  }

  console.error("PaperBoy console broadcast test send failed.");
  return "The test email could not be queued. Try again.";
}

export async function sendBroadcastTestEmailAction(
  _previous: BroadcastTestSendState,
  formData: FormData,
): Promise<BroadcastTestSendState> {
  const { organization, session } = await requireOrganization();
  const broadcastId = formString(formData, "broadcastId");

  try {
    const message = await queueBroadcastTestEmail(
      {
        actorUserId: session.user.id,
        broadcastId,
        from: formData.get("from"),
        html: formData.get("html"),
        orgId: organization.id,
        subject: formData.get("subject"),
        to: formData.get("to"),
      },
      {
        authorize: requireConsoleSendPermission,
        loadBroadcast: getBroadcast,
        queue: queueEmail,
      },
    );
    revalidatePath("/app");
    revalidatePath("/app/logs");
    return { error: null, queuedId: message.id };
  } catch (error) {
    return { error: testSendErrorMessage(error), queuedId: null };
  }
}
