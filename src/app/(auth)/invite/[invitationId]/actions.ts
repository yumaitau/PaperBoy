"use server";

import { revalidatePath } from "next/cache";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { auth } from "@/lib/auth";
import {
  isOrganizationInvitationId,
  organizationInvitePath,
} from "@/lib/organization-invite-access";
import {
  acceptOrganizationInvitation,
  OrganizationError,
} from "@/lib/organizations";
import { requireSession } from "@/lib/session";

export async function acceptInvitationFromLinkAction(formData: FormData) {
  const rawToken = formData.get("invitationToken");
  const invitationToken = typeof rawToken === "string" ? rawToken : "";
  if (!isOrganizationInvitationId(invitationToken)) {
    redirect("/sign-in");
  }

  const session = await requireSession();

  try {
    await acceptOrganizationInvitation({
      email: session.user.email,
      invitationToken,
      proof: "invite-link",
      userId: session.user.id,
    });
  } catch (error) {
    if (error instanceof OrganizationError) {
      redirect(`/invite/${invitationToken}?error=unavailable`);
    }
    console.error("PaperBoy invitation acceptance failed.");
    redirect(`/invite/${invitationToken}?error=failed`);
  }

  revalidatePath("/app", "layout");
  redirect("/app/organization?saved=accepted");
}

/** Sign out of the wrong account and open the same invitation again. */
export async function switchInvitationAccountAction(formData: FormData) {
  const invitationToken = formData.get("invitationToken");
  await auth.api.signOut({ headers: await headers() });
  redirect(
    isOrganizationInvitationId(invitationToken)
      ? organizationInvitePath(invitationToken)
      : "/sign-in",
  );
}
