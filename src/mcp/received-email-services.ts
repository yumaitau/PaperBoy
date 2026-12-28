import { requireKeyScope } from "@/lib/authorization";
import {
  getReceivedEmail,
  listReceivedEmailAttachments,
  listReceivedEmails,
} from "@/lib/inbound";
import { resolveShareOrigin, signReceivedAttachmentDownloadUrl } from "@/lib/message-sharing";
import type { PaperBoyMcpReceivedEmailServices } from "@/mcp/received-email-tools";

export const paperBoyMcpReceivedEmailServices: PaperBoyMcpReceivedEmailServices = {
  get: async (principal, receivedEmailId) => {
    requireKeyScope(principal.scopes, "messages.read");
    const { actorUserId, environment, orgId } = principal;
    return getReceivedEmail({ actorUserId, environment, orgId, receivedEmailId });
  },
  list: async (principal, page) => {
    requireKeyScope(principal.scopes, "messages.read");
    const { actorUserId, environment, orgId } = principal;
    return listReceivedEmails({ ...page, actorUserId, environment, orgId });
  },
  listAttachments: async (principal, receivedEmailId) => {
    requireKeyScope(principal.scopes, "messages.read");
    const { actorUserId, environment, orgId } = principal;
    const attachments = await listReceivedEmailAttachments({
      actorUserId,
      environment,
      orgId,
      receivedEmailId,
    });
    if (attachments.length === 0) return [];
    const baseUrl = resolveShareOrigin("http://localhost:3000");
    return attachments.map((attachment) => ({
      ...attachment,
      downloadUrl: signReceivedAttachmentDownloadUrl({
        attachmentId: attachment.id,
        baseUrl,
        receivedEmailId,
      }).url,
    }));
  },
};
