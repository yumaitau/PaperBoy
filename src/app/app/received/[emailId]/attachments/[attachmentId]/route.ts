import { attachmentDownloadResponse } from "@/lib/attachment-download";
import { AuthorizationError } from "@/lib/authorization";
import { readReceivedEmailAttachment } from "@/lib/inbound";
import { MessageStatusError } from "@/lib/message-status-core";
import { requireOrganization } from "@/lib/session";

function failure(message: string, status: number): Response {
  return new Response(message, {
    headers: {
      "Cache-Control": "private, no-store",
      "Content-Type": "text/plain; charset=utf-8",
      "X-Content-Type-Options": "nosniff",
    },
    status,
  });
}

export async function GET(
  _request: Request,
  context: { params: Promise<{ attachmentId: string; emailId: string }> },
) {
  const { organization, session } = await requireOrganization();
  const { attachmentId, emailId } = await context.params;
  try {
    const attachment = await readReceivedEmailAttachment({
      actorUserId: session.user.id,
      attachmentId,
      orgId: organization.id,
      receivedEmailId: emailId,
    });
    return attachmentDownloadResponse({ ...attachment, cacheControl: "private, no-store" });
  } catch (error) {
    if (error instanceof AuthorizationError) {
      return failure("Your role cannot read received mail.", 403);
    }
    if (error instanceof MessageStatusError) {
      return failure("Attachment not found.", 404);
    }
    console.error("PaperBoy received attachment download failed.");
    return failure("The attachment could not be read. Try again.", 500);
  }
}
