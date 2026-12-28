import "server-only";

import { cache } from "react";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { auth } from "@/lib/auth";
import {
  ensureDefaultOrganization,
  getActiveOrganizationContext,
} from "@/lib/organizations";
import { PAGE_ORGANIZATION_FIELD } from "@/components/ui/page-organization";
import { signInPath } from "@/lib/sign-in-path";
import { effectiveUserTimeZone } from "@/lib/timezone-policy";

export const getSession = cache(async () => {
  const session = await auth.api.getSession({
    headers: await headers(),
  });

  if (!session) {
    return null;
  }

  const organizationIds = await ensureDefaultOrganization(session.user);

  return {
    ...session,
    user: {
      ...session.user,
      ...organizationIds,
      timezone: effectiveUserTimeZone(session.user.timezone),
    },
  };
});

export async function requireSession() {
  const session = await getSession();

  if (!session) {
    redirect(signInPath());
  }

  return session;
}

/**
 * The organisation somebody works in now. Forms that make something new say which
 * one their page was about. Another tab may have switched since, and an invitation
 * or a live key would then be for the wrong one.
 */
export async function requireOrganization(form?: FormData) {
  const session = await requireSession();
  const organization = await cachedOrganizationContext(session.user.id);
  const page = form?.get(PAGE_ORGANIZATION_FIELD);
  if (typeof page === "string" && page !== organization.id) {
    redirect("/app/organization?error=switched_organization");
  }

  return { organization, session };
}

const cachedOrganizationContext = cache(getActiveOrganizationContext);
