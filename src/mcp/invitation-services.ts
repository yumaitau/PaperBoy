import { requireKeyScope } from "@/lib/authorization";
import {
  inviteAndEmailOrganizationMember,
  listOrganizationInvitationsForActor,
} from "@/lib/organization-invites";
import { OrganizationError, revokeOrganizationInvitation } from "@/lib/organizations";
import type { PaperBoyMcpInvitationServices } from "@/mcp/invitation-tools";

export const paperBoyMcpInvitationServices: PaperBoyMcpInvitationServices = {
  invite: (principal, input) => {
    requireKeyScope(principal.scopes, "members.invite");
    if (principal.environment !== "live") {
      throw new OrganizationError("LIVE_KEY_REQUIRED");
    }
    return inviteAndEmailOrganizationMember({
      actorUserId: principal.actorUserId,
      email: input.email,
      orgId: principal.orgId,
      role: input.role,
    });
  },
  list: (principal) => {
    requireKeyScope(principal.scopes, "members.read");
    return listOrganizationInvitationsForActor({
      actorUserId: principal.actorUserId,
      orgId: principal.orgId,
    });
  },
  revoke: async (principal, invitationId) => {
    requireKeyScope(principal.scopes, "members.invite");
    if (principal.environment !== "live") {
      throw new OrganizationError("LIVE_KEY_REQUIRED");
    }
    await revokeOrganizationInvitation({
      actorUserId: principal.actorUserId,
      invitationId,
      orgId: principal.orgId,
    });
  },
};
