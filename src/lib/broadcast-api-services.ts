import type { ApiKeyPrincipal } from "@/lib/api-key-auth";
import { requireKeyScope, type OrgPermission } from "@/lib/authorization";
import { BroadcastError } from "@/lib/broadcast-core";
import type { BroadcastHttpServices } from "@/lib/broadcast-http";
import {
  cancelBroadcast,
  createBroadcast,
  deleteBroadcast,
  getBroadcast,
  listBroadcastClickedLinks,
  listBroadcastRecipients,
  listBroadcasts,
  pauseBroadcast,
  resumeBroadcast,
  sendBroadcast,
  updateScheduledBroadcast,
} from "@/lib/broadcasts";

function actorUserId(
  principal: ApiKeyPrincipal,
  permission: OrgPermission,
): string {
  requireKeyScope(principal.scopes, permission);

  if (!principal.actorUserId) {
    throw new BroadcastError("MEMBERSHIP_REQUIRED");
  }

  return principal.actorUserId;
}

function context(principal: ApiKeyPrincipal, broadcastId: string) {
  return {
    actorUserId: actorUserId(principal, "broadcasts.read"),
    broadcastId,
    orgId: principal.orgId,
  };
}

/**
 * What a key may change a broadcast with. A test key has no say over a live one,
 * which it is not told apart from one that does not exist, as with emails.
 */
async function changeContext(
  principal: ApiKeyPrincipal,
  broadcastId: string,
  permission: "broadcasts.control" | "broadcasts.delete" = "broadcasts.control",
) {
  const target = {
    actorUserId: actorUserId(principal, permission),
    broadcastId,
    orgId: principal.orgId,
  };
  if (principal.environment === "test") {
    const { environment } = await getBroadcast(target);
    if (environment !== "test") throw new BroadcastError("BROADCAST_NOT_FOUND");
  }
  return target;
}

export const broadcastApiServices: BroadcastHttpServices = {
  cancel: async (principal, broadcastId) =>
    cancelBroadcast(await changeContext(principal, broadcastId)),
  create: (principal, payload, idempotencyKey) => {
    requireKeyScope(principal.scopes, "broadcasts.create");
    return createBroadcast({ idempotencyKey, payload, principal });
  },
  delete: async (principal, broadcastId) =>
    deleteBroadcast(await changeContext(principal, broadcastId, "broadcasts.delete")),
  get: (principal, broadcastId) =>
    getBroadcast(context(principal, broadcastId)),
  list: (principal) =>
    listBroadcasts({
      actorUserId: actorUserId(principal, "broadcasts.read"),
      orgId: principal.orgId,
    }),
  listClickedLinks: (principal, broadcastId) =>
    listBroadcastClickedLinks({
      actorUserId: actorUserId(principal, "broadcasts.read"),
      broadcastId,
      orgId: principal.orgId,
    }),
  listRecipients: (principal, broadcastId, filter) =>
    listBroadcastRecipients({
      actorUserId: actorUserId(principal, "broadcasts.read"),
      after: filter.after,
      broadcastId,
      bounceType: filter.bounceType,
      email: filter.email,
      limit: filter.limit,
      orgId: principal.orgId,
      type: filter.type,
    }),
  send: async (principal, broadcastId, payload) =>
    sendBroadcast({ ...(await changeContext(principal, broadcastId)), payload }),
  pause: async (principal, broadcastId) =>
    pauseBroadcast(await changeContext(principal, broadcastId)),
  resume: async (principal, broadcastId) =>
    resumeBroadcast(await changeContext(principal, broadcastId)),
  update: async (principal, broadcastId, payload) =>
    updateScheduledBroadcast({ ...(await changeContext(principal, broadcastId)), payload }),
};
