import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { AuthForm } from "@/components/auth-form";
import { ActionButton } from "@/components/ui/submit-button";
import { firstSearchParam } from "@/lib/console-flash";
import { findOrganizationInvitationForLink } from "@/lib/organizations";
import { organizationInvitePath } from "@/lib/organization-invite-access";
import { getSession } from "@/lib/session";
import {
  acceptInvitationFromLinkAction,
  switchInvitationAccountAction,
} from "./actions";

export const metadata: Metadata = {
  robots: { follow: false, index: false },
  title: "Accept invitation · PaperBoy",
};

type InvitePageProps = {
  params: Promise<{ invitationId: string }>;
  searchParams: Promise<{ error?: string | string[]; mode?: string | string[] }>;
};

export default async function InvitePage({
  params,
  searchParams,
}: InvitePageProps) {
  const [{ invitationId }, status, session] = await Promise.all([
    params,
    searchParams,
    getSession(),
  ]);
  const error = firstSearchParam(status.error);
  const requestedMode = firstSearchParam(status.mode);
  const invitation = await findOrganizationInvitationForLink(invitationId);

  if (!invitation || invitation.revokedAt || invitation.expired) {
    return (
      <section className="auth-card">
        <p className="auth-kicker">Invitation</p>
        <h1>
          {invitation?.expired && !invitation.revokedAt
            ? "This invitation has expired"
            : "This invitation is no longer available"}
        </h1>
        <p className="auth-intro">
          Ask an owner or admin to send a new PaperBoy invitation to your
          email address.
        </p>
      </section>
    );
  }

  const invitePath = organizationInvitePath(invitationId);
  const sessionEmail = session?.user.email.trim().toLowerCase() ?? null;
  const invitedEmail = invitation.email;
  const matchingSession = sessionEmail === invitedEmail;

  if (invitation.requiresVerifiedEmail && (!matchingSession || !session?.user.emailVerified)) {
    return (
      <section className="auth-card">
        <h1>This invitation needs a new link</h1>
        <p className="auth-intro">
          Ask an owner or admin to resend your invitation. Older links cannot
          verify your email address. If you already have a verified PaperBoy
          account, sign in with the invited address to accept it.
        </p>
        <Link
          className="btn btn-primary auth-submit"
          href={`/sign-in?callbackURL=${encodeURIComponent(invitePath)}`}
        >
          Sign in
        </Link>
      </section>
    );
  }

  if (invitation.acceptedAt) {
    if (matchingSession) {
      redirect("/app");
    }

    return (
      <section className="auth-card">
        <p className="auth-kicker">Invitation</p>
        <h1>This invitation has already been accepted</h1>
        <p className="auth-intro">
          Sign in with {invitedEmail} if you already joined {invitation.orgName}.
        </p>
      </section>
    );
  }

  if (matchingSession) {
    return (
      <section className="auth-card">
        <p className="auth-kicker">Invitation</p>
        <h1>Join {invitation.orgName}</h1>
        <p className="auth-intro">
          You were invited as {invitation.role}. Accept to make this your
          active organisation.
        </p>
        {error === "unavailable" ? (
          <p className="form-error" role="alert">
            That invitation is no longer available.
          </p>
        ) : error === "failed" ? (
          <p className="form-error" role="alert">
            That invitation could not be accepted right now. Try again.
          </p>
        ) : null}
        <form action={acceptInvitationFromLinkAction}>
          <input name="invitationToken" type="hidden" value={invitationId} />
          <ActionButton className="btn btn-primary auth-submit">
            Accept invitation
          </ActionButton>
        </form>
      </section>
    );
  }

  if (session) {
    return (
      <section className="auth-card">
        <p className="auth-kicker">Invitation</p>
        <h1>Wrong account</h1>
        <p className="auth-intro">
          You are signed in as {session.user.email}, but this invitation was
          sent to {invitedEmail}.
        </p>
        <form action={switchInvitationAccountAction}>
          <input name="invitationToken" type="hidden" value={invitationId} />
          <ActionButton className="btn btn-primary auth-submit">
            Sign out and continue
          </ActionButton>
        </form>
      </section>
    );
  }

  const mode = requestedMode === "sign-in" ? "sign-in" : "sign-up";

  return (
    <AuthForm
      allowSignUp
      callbackURL={invitePath}
      defaultEmail={invitedEmail}
      intro={
        mode === "sign-up"
          ? `Create an account with ${invitedEmail} to join ${invitation.orgName} as ${invitation.role}.`
          : `Sign in with ${invitedEmail} to join ${invitation.orgName} as ${invitation.role}.`
      }
      lockEmail={mode === "sign-up"}
      mode={mode}
      switchHref={
        mode === "sign-up" ? `${invitePath}?mode=sign-in` : invitePath
      }
      title={`Join ${invitation.orgName}`}
    />
  );
}
