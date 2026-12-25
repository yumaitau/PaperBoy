import { AttachmentStorageError } from "@/lib/attachment-storage";
import { AuthorizationError } from "@/lib/authorization";
import { buildOwnerMessageMime } from "@/lib/message-mime";
import { MessageStatusError } from "@/lib/message-status-core";
import { requireOrganization } from "@/lib/session";

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function failure(message: string, status: number): Response {
  return new Response(message, {
    headers: {
      "Cache-Control": "private, no-store",
      "Content-Type": "text/plain; charset=utf-8",
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
    },
    status,
  });
}

export async function GET(
  _request: Request,
  context: { params: Promise<{ messageId: string }> },
) {
  const { organization, session } = await requireOrganization();
  const { messageId } = await context.params;
  if (!UUID_PATTERN.test(messageId)) {
    return failure("Message not found.", 404);
  }

  try {
    const content = await buildOwnerMessageMime({
      actorUserId: session.user.id,
      messageId,
      orgId: organization.id,
    });
    const safeId =
      messageId.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 64) || "message";
    return new Response(new Uint8Array(content), {
      headers: {
        "Cache-Control": "private, no-store",
        "Content-Disposition": `attachment; filename="paperboy-${safeId}.eml"`,
        "Content-Security-Policy": "default-src 'none'; sandbox",
        "Content-Type": "message/rfc822",
        "Referrer-Policy": "no-referrer",
        "X-Content-Type-Options": "nosniff",
      },
      status: 200,
    });
  } catch (error) {
    if (error instanceof AuthorizationError) {
      return failure("Only organization owners can download MIME.", 403);
    }
    if (error instanceof MessageStatusError) {
      return failure(
        error.code === "MESSAGE_NOT_FOUND"
          ? "Message not found."
          : "Organization membership required.",
        error.code === "MESSAGE_NOT_FOUND" ? 404 : 403,
      );
    }
    if (error instanceof AttachmentStorageError) {
      return failure("Stored attachments are unavailable.", 503);
    }
    console.error("PaperBoy MIME download failed.");
    return failure("MIME download failed.", 500);
  }
}
