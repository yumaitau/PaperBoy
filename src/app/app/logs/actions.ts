"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { AuthorizationError, can } from "@/lib/authorization";
import { DomainError } from "@/lib/domain-core";
import { EmailError } from "@/lib/email-core";
import { getMessageDetailWithEvents } from "@/lib/message-events";
import { MessageLifecycleError, retryEmail } from "@/lib/message-lifecycle";
import { MessageStatusError } from "@/lib/message-status-core";
import {
  OutboundProviderConfigurationError,
  providerConfigurationErrorMessage,
} from "@/lib/outbound-provider-configuration";
import { dispatchQueuedOrganizationMessages } from "@/lib/queued-delivery";
import { requireOrganization } from "@/lib/session";
import { formatDateTime } from "@/lib/time";

export type MessageDrawerResult =
  | {
      error: string;
      ok: false;
    }
  | {
      canDownloadMime: boolean;
      events: {
        createdAt: string;
        id: string;
        type: string;
      }[];
      message: {
        attachments: {
          contentId: string | null;
          contentType: string;
          filename: string;
          id: string;
          size: number;
        }[];
        attemptCount: number;
        bcc: string[];
        cc: string[];
        createdAt: string;
        deliveryMode: string;
        domainId: string | null;
        environment: string;
        failureReason: string | null;
        from: string;
        headers: Record<string, string>;
        html: string | null;
        id: string;
        lastErrorCode: string | null;
        nextAttemptAt: string | null;
        sentAt: string | null;
        status: string;
        subject: string;
        tags: { name: string; value: string }[];
        text: string | null;
        to: string[];
        updatedAt: string;
      };
      ok: true;
      timeZone: string;
    };

function safeError(error: unknown): MessageDrawerResult {
  if (error instanceof AuthorizationError) {
    return { error: "Your role cannot read this message.", ok: false };
  }
  if (error instanceof MessageStatusError) {
    return {
      error:
        error.code === "MESSAGE_NOT_FOUND"
          ? "That message is no longer available in this organisation."
          : "Your organisation membership is no longer available.",
      ok: false,
    };
  }
  console.error("PaperBoy console message drawer failed.");
  return { error: "The message details could not be loaded.", ok: false };
}

/**
 * Load drawer content for the signed-in user's current organization, deriving the
 * message environment from its authorized delivery record. Dates use the user's
 * timezone; attachment bytes and raw event data are not returned to the client.
 * Read failures become safe UI errors. Session/organization redirects propagate.
 * The download flag controls presentation; the MIME endpoint authorizes again.
 */
export async function getMessageDrawerAction(
  messageId: string,
): Promise<MessageDrawerResult> {
  const { organization, session } = await requireOrganization();
  if (!can(organization.role, "messages.read")) {
    return { error: "Your role cannot read this message.", ok: false };
  }
  if (typeof messageId !== "string") {
    return {
      error: "That message is no longer available in this organisation.",
      ok: false,
    };
  }

  try {
    const { events, message } = await getMessageDetailWithEvents({
      actorUserId: session.user.id,
      messageId,
      orgId: organization.id,
    });
    const timestamp = (value: Date | null) =>
      value ? formatDateTime(value, session.user.timezone) : null;

    return {
      canDownloadMime: can(organization.role, "messages.downloadMime"),
      events: events.map((event) => ({
        createdAt: formatDateTime(event.createdAt, session.user.timezone),
        id: event.id,
        type: event.type,
      })),
      message: {
        attachments: message.attachments.map((attachment) => ({
          contentId: attachment.contentId,
          contentType: attachment.contentType,
          filename: attachment.filename,
          id: attachment.id,
          size: attachment.size,
        })),
        attemptCount: message.attemptCount,
        bcc: message.bcc,
        cc: message.cc,
        createdAt: formatDateTime(message.createdAt, session.user.timezone),
        deliveryMode: message.deliveryMode,
        domainId: message.domainId,
        environment: message.environment,
        failureReason: message.failureReason,
        from: message.from,
        headers: message.headers,
        html: message.html,
        id: message.id,
        lastErrorCode: message.lastErrorCode,
        nextAttemptAt: timestamp(message.nextAttemptAt),
        sentAt: timestamp(message.sentAt),
        status: message.status,
        subject: message.subject,
        tags: message.tags,
        text: message.text,
        to: message.to,
        updatedAt: formatDateTime(message.updatedAt, session.user.timezone),
      },
      ok: true,
      timeZone: session.user.timezone,
    };
  } catch (error) {
    return safeError(error);
  }
}

function retryErrorMessage(error: unknown): string {
  if (error instanceof AuthorizationError) return "Your role cannot send email.";
  if (error instanceof MessageLifecycleError) {
    if (error.code === "MESSAGE_NOT_FOUND") {
      return "That message is no longer available in this organisation.";
    }
    if (error.code === "MEMBERSHIP_REQUIRED") {
      return "Your organisation membership is no longer available.";
    }
    return "This email has changed since you opened it. Close it and open it again.";
  }
  if (error instanceof EmailError && error.code === "RECIPIENT_SUPPRESSED") {
    return "A recipient is on the suppression list, or is no longer a contact of the broadcast's audience, so this email cannot be sent again.";
  }
  if (error instanceof DomainError) {
    return "The sender's domain is not ready for live sending. Check its DNS and DKIM status under Domains.";
  }
  if (error instanceof OutboundProviderConfigurationError) {
    return providerConfigurationErrorMessage(error);
  }
  console.error("PaperBoy console message retry failed.");
  return "The email could not be queued. Try again.";
}

/** Queue a failed email again, then load the drawer as it now stands. */
export async function retryMessageAction(
  messageId: string,
): Promise<MessageDrawerResult> {
  const { organization, session } = await requireOrganization();
  if (typeof messageId !== "string") {
    return {
      error: "That message is no longer available in this organisation.",
      ok: false,
    };
  }

  try {
    await retryEmail({
      messageId,
      principal: { actorUserId: session.user.id, orgId: organization.id },
    });
  } catch (error) {
    return { error: retryErrorMessage(error), ok: false };
  }

  revalidatePath("/app");
  revalidatePath("/app/logs");
  return getMessageDrawerAction(messageId);
}

export async function sendQueuedMessagesAction(): Promise<void> {
  const { organization, session } = await requireOrganization();
  if (!can(organization.role, "messages.send")) {
    redirect("/app/logs?status=queued&error=forbidden");
  }

  let result;
  try {
    result = await dispatchQueuedOrganizationMessages({
      actorUserId: session.user.id,
      orgId: organization.id,
    });
  } catch (error) {
    if (error instanceof AuthorizationError) {
      redirect("/app/logs?status=queued&error=forbidden");
    }
    console.error("PaperBoy console queued dispatch failed.");
    redirect("/app/logs?status=queued&error=send");
  }

  revalidatePath("/app");
  revalidatePath("/app/logs");
  const query = new URLSearchParams({
    dispatched: String(result.dispatched),
    remaining: String(result.remaining),
    status: "queued",
  });
  redirect(`/app/logs?${query.toString()}`);
}
