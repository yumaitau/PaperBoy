import type { Metadata } from "next";
import { unsubscribeAction } from "./actions";
import { PaperboyLogo } from "@/components/brand/paperboy-logo";
import { ActionButton } from "@/components/ui/submit-button";
import { firstSearchParam } from "@/lib/console-flash";
import {
  readUnsubscribeToken,
  UnsubscribeConfigurationError,
} from "@/lib/unsubscribe-core";

export const metadata: Metadata = {
  robots: { follow: false, index: false },
  title: "Email preferences · PaperBoy",
};

type Props = {
  searchParams: Promise<{
    status?: string | string[];
    token?: string | string[];
  }>;
};

export default async function UnsubscribePage({ searchParams }: Props) {
  const params = await searchParams;
  const status = firstSearchParam(params.status);
  const token = firstSearchParam(params.token) ?? "";
  let valid = false;
  try {
    valid = Boolean(token && readUnsubscribeToken({ token }));
  } catch (error) {
    if (!(error instanceof UnsubscribeConfigurationError)) throw error;
  }

  return (
    <main className="auth-shell">
      <section className="auth-card">
        <PaperboyLogo compact />
        <h1>Email preferences</h1>
        {status === "done" ? (
          <>
            <p className="form-success" role="status">
              You have been unsubscribed. This sender can no longer email you.
            </p>
            <p>There is nothing more to do. You can close this page.</p>
          </>
        ) : status === "error" ? (
          <p className="form-error" role="alert">
            We could not save your unsubscribe request right now. Please reopen
            the link from your email and try again.
          </p>
        ) : status === "invalid" || !valid ? (
          <p className="form-error" role="alert">
            This unsubscribe link is invalid or no longer available. Use the
            original link from the email or contact the sender.
          </p>
        ) : (
          <>
            <p className="auth-intro">
              Confirm that you no longer want any email from the organisation
              that sent you this link.
            </p>
            <form action={unsubscribeAction}>
              <input name="token" type="hidden" value={token} />
              <ActionButton className="btn btn-primary">
                Unsubscribe me
              </ActionButton>
            </form>
            <p className="field-help unsubscribe-note">
              Nothing changes until you confirm, because some mail filters open
              links before you do.
            </p>
          </>
        )}
      </section>
    </main>
  );
}
