"use client";

import { type FormEvent, useEffect, useRef, useState } from "react";
import { SubmitButton, useHydrated } from "@/components/ui/submit-button";
import { authClient } from "@/lib/auth-client";
import { authErrorMessage, challengeRanOut } from "@/lib/auth-errors";
import { safeAuthCallbackPath } from "@/lib/organization-invite-access";

type VerificationMethod = "backup" | "totp";

export function TwoFactorForm({
  callbackURL: rawCallbackURL = "/app",
}: {
  callbackURL?: string;
}) {
  const callbackURL = safeAuthCallbackPath(rawCallbackURL);
  // Until the scripts run a click would be lost, and the code go in the wrong box.
  const hydrated = useHydrated();
  const [error, setError] = useState<string | null>(null);
  const [ranOut, setRanOut] = useState(false);
  const [isPending, setIsPending] = useState(false);
  const [method, setMethod] = useState<VerificationMethod>("totp");
  const mountedRef = useRef(true);
  const pendingRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pendingRef.current) return;
    pendingRef.current = true;
    setError(null);
    setIsPending(true);
    const form = new FormData(event.currentTarget);
    const rawCode = form.get("code");
    const code = typeof rawCode === "string" ? rawCode.replace(/\s/g, "") : "";
    const trustDevice = form.get("trustDevice") === "on";
    try {
      const result =
        method === "totp"
          ? await authClient.twoFactor.verifyTotp({ code, trustDevice })
          : await authClient.twoFactor.verifyBackupCode({
              code,
              disableSession: false,
              trustDevice,
            });

      if (!mountedRef.current) return;

      if (result.error && challengeRanOut(result.error)) {
        setRanOut(true);
        return;
      }
      if (result.error) {
        setError(
          authErrorMessage(
            result.error,
            method === "totp"
              ? "That authenticator code is invalid or expired."
              : "That backup code is invalid or has already been used.",
          ),
        );
        pendingRef.current = false;
        setIsPending(false);
        return;
      }

      window.location.replace(callbackURL);
    } catch {
      pendingRef.current = false;
      if (mountedRef.current) {
        setError(
          "Verification could not be completed. Check your connection and try again.",
        );
        setIsPending(false);
      }
    }
  }

  if (ranOut) {
    return (
      <section className="auth-card" aria-labelledby="two-factor-title">
        <p className="auth-kicker">Second factor</p>
        <h1 id="two-factor-title">Sign in again</h1>
        <p className="form-error" role="alert">
          This sign-in has run out, so no code can finish it. Your code may well have been right.
        </p>
        <a className="btn btn-primary auth-submit" href={`/sign-in?callbackURL=${encodeURIComponent(callbackURL)}`}>
          Back to sign-in
        </a>
      </section>
    );
  }

  return (
    <section className="auth-card" aria-labelledby="two-factor-title">
      <p className="auth-kicker">Second factor</p>
      <h1 id="two-factor-title">Verify it’s you</h1>
      <p className="auth-intro">
        Enter a code from your authenticator app, or use one recovery code.
      </p>

      <div className="auth-methods" role="group" aria-label="Verification method">
        <button
          aria-pressed={method === "totp"}
          className="btn"
          data-starting={hydrated ? undefined : ""}
          disabled={isPending || !hydrated}
          onClick={() => {
            setError(null);
            setMethod("totp");
          }}
          type="button"
        >
          Authenticator code
        </button>
        <button
          aria-pressed={method === "backup"}
          className="btn"
          data-starting={hydrated ? undefined : ""}
          disabled={isPending || !hydrated}
          onClick={() => {
            setError(null);
            setMethod("backup");
          }}
          type="button"
        >
          Recovery code
        </button>
      </div>

      <form method="post" onSubmit={handleSubmit}>
        <div className="field">
          <label htmlFor="two-factor-code">
            {method === "totp" ? "Six-digit code" : "Recovery code"}
          </label>
          <input
            autoComplete="one-time-code"
            autoFocus
            id="two-factor-code"
            inputMode={method === "totp" ? "numeric" : "text"}
            key={method}
            maxLength={method === "totp" ? 7 : 64}
            minLength={method === "totp" ? 6 : 4}
            name="code"
            // Authenticator apps show a code as "123 456".
            pattern={method === "totp" ? "[0-9]{3} ?[0-9]{3}" : undefined}
            required
            type="text"
          />
        </div>

        <label className="checkbox-row">
          <input name="trustDevice" type="checkbox" />
          Trust this device for 30 days
        </label>

        {error ? (
          <p className="form-error" role="alert">
            {error}
          </p>
        ) : null}

        <SubmitButton
          className="btn btn-primary auth-submit"
          disabled={isPending}
        >
          {isPending ? "Verifying…" : "Verify and continue"}
        </SubmitButton>
      </form>
    </section>
  );
}
