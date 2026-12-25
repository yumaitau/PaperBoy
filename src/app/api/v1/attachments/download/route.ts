import { attachmentDownloadResponse } from "@/lib/attachment-download";
import { MessageStatusError } from "@/lib/message-status-core";
import {
  downloadSharedAttachment,
  ShareConfigurationError,
} from "@/lib/message-sharing";

export async function GET(request: Request) {
  const token = new URL(request.url).searchParams.get("token");

  if (!token) {
    return Response.json(
      {
        error: {
          code: "not_found",
          message: "This download link is invalid or expired.",
        },
      },
      { headers: { "Cache-Control": "no-store" }, status: 404 },
    );
  }

  try {
    const attachment = await downloadSharedAttachment({ token });
    return attachmentDownloadResponse(attachment);
  } catch (error) {
    if (error instanceof MessageStatusError) {
      return Response.json(
        {
          error: {
            code: "not_found",
            message: "This download link is invalid or expired.",
          },
        },
        { headers: { "Cache-Control": "no-store" }, status: 404 },
      );
    }

    if (error instanceof ShareConfigurationError) {
      return Response.json(
        {
          error: {
            code: "share_unavailable",
            message:
              "The operator must configure PAPERBOY_SHARE_SIGNING_KEY to enable attachment downloads.",
          },
        },
        { headers: { "Cache-Control": "no-store" }, status: 503 },
      );
    }

    console.error("PaperBoy attachment download failed.");
    return Response.json(
      {
        error: {
          code: "attachment_storage_unavailable",
          message: "Attachment storage is unavailable.",
        },
      },
      { headers: { "Cache-Control": "no-store" }, status: 503 },
    );
  }
}
