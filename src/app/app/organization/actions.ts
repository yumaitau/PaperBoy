"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { AuthorizationError } from "@/lib/authorization";
import { changedFields } from "@/lib/changed-fields";
import { inviteAndEmailOrganizationMember } from "@/lib/organization-invites";
import {
  OpenTrackingConfigurationError,
  OpenTrackingSettingsError,
} from "@/lib/open-tracking-core";
import { updateOpenTrackingSettings } from "@/lib/open-tracking";
import { OutboundProviderConfigurationError } from "@/lib/outbound-provider-configuration";
import { testConfiguredOutboundProvider } from "@/lib/outbound-provider-runtime";
import {
  OutboundProviderSettingsError,
  testOutboundProviderConnection,
  updateOutboundProviderSettings,
} from "@/lib/outbound-providers";
import {
  RateLimitConfigurationError,
  RateLimitSettingsError,
} from "@/lib/rate-limit-core";
import { updateRateLimitSettings } from "@/lib/rate-limits";
import {
  acceptOrganizationInvitation,
  OrganizationError,
  renameOrganization,
  changeOrganizationMemberRole,
  leaveOrganization,
  removeOrganizationMember,
  revokeOrganizationInvitation,
  switchActiveOrganization,
} from "@/lib/organizations";
import { requireOrganization, requireSession } from "@/lib/session";

function errorLocation(error: unknown): string {
  if (error instanceof AuthorizationError) {
    return "/app/organization?error=forbidden";
  }

  if (error instanceof OrganizationError) {
    return `/app/organization?error=${error.code.toLowerCase()}`;
  }

  if (error instanceof RateLimitSettingsError) {
    return error.code === "MEMBERSHIP_REQUIRED"
      ? "/app/organization?error=membership_required"
      : "/app/organization?error=invalid_rate_limits";
  }

  if (error instanceof RateLimitConfigurationError) {
    return "/app/organization?error=rate_limit_configuration";
  }

  if (error instanceof OpenTrackingSettingsError) {
    return error.code === "MEMBERSHIP_REQUIRED"
      ? "/app/organization?error=membership_required"
      : "/app/organization?error=invalid_open_tracking";
  }

  if (error instanceof OpenTrackingConfigurationError) {
    return "/app/organization?error=open_tracking_configuration";
  }

  if (error instanceof OutboundProviderSettingsError) {
    if (error.code === "MEMBERSHIP_REQUIRED") {
      return "/app/organization?error=membership_required";
    }
    if (error.code === "DOMAIN_NOT_FOUND") {
      return "/app/organization?error=provider_domain_not_found";
    }
    return "/app/organization?error=invalid_provider_settings";
  }

  if (error instanceof OutboundProviderConfigurationError) {
    return `/app/organization?error=provider_${error.code.toLowerCase()}`;
  }

  console.error("PaperBoy console organization action failed.");
  return "/app/organization?error=unexpected";
}

export async function inviteMemberAction(formData: FormData) {
  const { organization, session } = await requireOrganization(formData);
  let invited: Awaited<ReturnType<typeof inviteAndEmailOrganizationMember>>;

  try {
    invited = await inviteAndEmailOrganizationMember({
      actorUserId: session.user.id,
      email: formData.get("email"),
      orgId: organization.id,
      orgName: organization.name,
      role: formData.get("role"),
    });
  } catch (error) {
    redirect(errorLocation(error));
  }

  revalidatePath("/app");
  revalidatePath("/app/logs");
  revalidatePath("/app/organization");
  const query = new URLSearchParams();
  if (!invited.emailError) query.set("saved", "invitation");
  if (invited.queuedId) query.set("queued", invited.queuedId);
  if (invited.emailError) query.set("error", invited.emailError.toLowerCase());
  redirect(`/app/organization?${query.toString()}`);
}

export async function revokeInvitationAction(formData: FormData) {
  const { organization, session } = await requireOrganization();

  try {
    await revokeOrganizationInvitation({
      actorUserId: session.user.id,
      invitationId: formString(formData, "invitationId"),
      orgId: organization.id,
    });
  } catch (error) {
    redirect(errorLocation(error));
  }

  revalidatePath("/app/organization");
  redirect("/app/organization?saved=invitation-withdrawn");
}

function formString(formData: FormData, key: string): string {
  const value = formData.get(key);
  return typeof value === "string" ? value : "";
}

export async function acceptInvitationAction(formData: FormData) {
  const session = await requireSession();

  try {
    await acceptOrganizationInvitation({
      email: session.user.email,
      invitationId: formString(formData, "invitationId"),
      proof: "verified-session",
      userId: session.user.id,
    });
  } catch (error) {
    redirect(errorLocation(error));
  }

  revalidatePath("/app", "layout");
  redirect("/app/organization?saved=accepted");
}

export async function switchOrganizationAction(formData: FormData) {
  const session = await requireSession();

  try {
    await switchActiveOrganization({
      orgId: formString(formData, "orgId"),
      userId: session.user.id,
    });
  } catch (error) {
    redirect(errorLocation(error));
  }

  revalidatePath("/app", "layout");
  redirect("/app/organization");
}

export async function renameOrganizationAction(formData: FormData) {
  const { organization, session } = await requireOrganization(formData);

  try {
    await renameOrganization({
      actorUserId: session.user.id,
      name: formData.get("name"),
      orgId: organization.id,
    });
  } catch (error) {
    redirect(errorLocation(error));
  }

  revalidatePath("/app", "layout");
  redirect("/app/organization?saved=renamed");
}

export async function removeMemberAction(formData: FormData) {
  const { organization, session } = await requireOrganization();

  try {
    await removeOrganizationMember({
      actorUserId: session.user.id,
      membershipId: formString(formData, "membershipId"),
      orgId: organization.id,
    });
  } catch (error) {
    redirect(errorLocation(error));
  }

  revalidatePath("/app/organization");
  revalidatePath("/app/api-keys");
  redirect("/app/organization?saved=removed");
}

export async function changeMemberRoleAction(formData: FormData) {
  const { organization, session } = await requireOrganization();

  try {
    await changeOrganizationMemberRole({
      actorUserId: session.user.id,
      membershipId: formString(formData, "membershipId"),
      orgId: organization.id,
      role: formString(formData, "role"),
    });
  } catch (error) {
    redirect(errorLocation(error));
  }

  revalidatePath("/app/organization");
  redirect("/app/organization?saved=role");
}

export async function leaveOrganizationAction(formData: FormData) {
  const session = await requireSession();

  try {
    // The one on the page, which another tab may have switched away from.
    await leaveOrganization({
      actorUserId: session.user.id,
      orgId: formString(formData, "orgId"),
    });
  } catch (error) {
    redirect(errorLocation(error));
  }

  revalidatePath("/app", "layout");
  redirect("/app/organization?saved=left");
}

const UNSIGNED_INT_PATTERN = /^\d+$/;

function formLimit(value: FormDataEntryValue | null): number | null {
  if (value === null) return null;
  if (typeof value !== "string" || /[\u0000-\u001f\u007f]/.test(value)) {
    return Number.NaN;
  }
  const trimmed = value.trim();
  if (trimmed === "") return null;
  if (!UNSIGNED_INT_PATTERN.test(trimmed)) return Number.NaN;
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) ? parsed : Number.NaN;
}

export async function updateRateLimitsAction(formData: FormData) {
  const { organization, session } = await requireOrganization(formData);
  const changed = changedFields(formData, ["liveLimitPerMinute", "testLimitPerMinute"]);
  if (!changed) redirect("/app/organization?saved=rate-limits-unchanged");

  try {
    await updateRateLimitSettings({
      actorUserId: session.user.id,
      orgId: organization.id,
      payload: {
        ...("liveLimitPerMinute" in changed
          ? { live_limit_per_minute: formLimit(changed.liveLimitPerMinute) }
          : {}),
        ...("testLimitPerMinute" in changed
          ? { test_limit_per_minute: formLimit(changed.testLimitPerMinute) }
          : {}),
      },
    });
  } catch (error) {
    redirect(errorLocation(error));
  }

  revalidatePath("/app/organization");
  redirect("/app/organization?saved=rate-limits");
}

export async function updateOpenTrackingAction(formData: FormData) {
  const { organization, session } = await requireOrganization(formData);

  try {
    await updateOpenTrackingSettings({
      actorUserId: session.user.id,
      orgId: organization.id,
      payload: { enabled: formData.get("enabled") === "on" },
    });
  } catch (error) {
    redirect(errorLocation(error));
  }

  revalidatePath("/app/organization");
  redirect("/app/organization?saved=open-tracking");
}

export async function updateDefaultOutboundProviderAction(formData: FormData) {
  const { organization, session } = await requireOrganization(formData);

  try {
    await updateOutboundProviderSettings({
      actorUserId: session.user.id,
      orgId: organization.id,
      payload: { default_provider: formData.get("provider") },
    });
  } catch (error) {
    redirect(errorLocation(error));
  }

  revalidatePath("/app/organization");
  revalidatePath("/app/send");
  revalidatePath("/app/broadcasts");
  redirect("/app/organization?saved=outbound-provider");
}

export async function updateDomainOutboundProviderAction(formData: FormData) {
  const { organization, session } = await requireOrganization();
  const selected = formData.get("provider");

  try {
    await updateOutboundProviderSettings({
      actorUserId: session.user.id,
      orgId: organization.id,
      payload: {
        domain_overrides: [
          {
            domain_id: formData.get("domainId"),
            provider: selected === "" ? null : selected,
          },
        ],
      },
    });
  } catch (error) {
    redirect(errorLocation(error));
  }

  revalidatePath("/app/organization");
  revalidatePath("/app/send");
  revalidatePath("/app/broadcasts");
  redirect("/app/organization?saved=domain-provider");
}

export async function testOutboundProviderAction(formData: FormData) {
  const { organization, session } = await requireOrganization();
  let details: Awaited<
    ReturnType<typeof testOutboundProviderConnection>
  >["details"] = null;

  try {
    const result = await testOutboundProviderConnection({
      actorUserId: session.user.id,
      orgId: organization.id,
      payload: { provider: formData.get("provider") },
      testConnection: testConfiguredOutboundProvider,
    });
    details = result.details;
  } catch (error) {
    redirect(errorLocation(error));
  }

  const search = new URLSearchParams({ saved: "provider-tested" });
  if (details) {
    search.set("providerMode", details.accountMode);
    search.set("providerRegion", details.region);
    search.set("providerSending", String(details.sendingEnabled));
    search.set("providerDomainCount", String(details.verifiedDomains.length));
    search.set("providerDomains", details.verifiedDomains.slice(0, 20).join(","));
  }
  redirect(`/app/organization?${search.toString()}`);
}
