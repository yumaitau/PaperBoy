"use client";

import Link from "next/link";
import { type FormEvent, useEffect, useRef, useState } from "react";
import { SubmitButton } from "@/components/ui/submit-button";
import { authClient } from "@/lib/auth-client";
import { authErrorMessage } from "@/lib/auth-errors";
import { safeAuthCallbackPath } from "@/lib/organization-invite-access";
import { browserTimeZone } from "@/lib/time";

type AuthMode = "sign-in" | "sign-up";

function safeAuthSwitchHref(value: unknown, fallback: string): string {
  if (
    typeof value !== "string" ||
    value.length > 2048 ||
    !value.startsWith("/") ||
    value.startsWith("//") ||
    /[\u0000-\u001f\u007f\\]/.test(value)
  ) {
    return fallback;
  }
  let parsed: URL;
  try {
    parsed = new URL(value, "https://paperboy.invalid");
  } catch {
    return fallback;
  }
  if (parsed.origin !== "https://paperboy.invalid") {
    return fallback;
  }
  const path = parsed.pathname;
  if (
    path !== "/sign-in" &&
    path !== "/sign-up" &&
    path !== "/app" &&
    !path.startsWith("/app/") &&
    !path.startsWith("/invite/")
  ) {
    return fallback;
  }
  return `${path}${parsed.search}${parsed.hash}`;
}

const copy = {
  "sign-in": {
    title: "Sign in",
    submit: "Sign in",
    pending: "Signing in…",
    prompt: "New to PaperBoy?",
    linkLabel: "Create an account",
    linkHref: "/sign-up",
  },
  "sign-up": {
    title: "Create your account",
    submit: "Create account",
    pending: "Creating account…",
    prompt: "Already have an account?",
    linkLabel: "Sign in",
    linkHref: "/sign-in",
  },
} as const;

export function AuthForm({
  allowSignUp = false,
  callbackURL: rawCallbackURL = "/app",
  defaultEmail = "",
  intro,
  lockEmail = false,
  mode,
  switchHref,
  title,
}: {
  allowSignUp?: boolean;
  callbackURL?: string;
  defaultEmail?: string;
  intro?: string;
  lockEmail?: boolean;
  mode: AuthMode;
  switchHref?: string;
  title?: string;
}) {
  const callbackURL = safeAuthCallbackPath(rawCallbackURL);
  const [error, setError] = useState<string | null>(null);
  const [isPending, setIsPending] = useState(false);
  const mountedRef = useRef(true);
  const pendingRef = useRef(false);
  const labels = copy[mode];
  const resolvedSwitchHref = safeAuthSwitchHref(switchHref, labels.linkHref);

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

    const formData = new FormData(event.currentTarget);
    const rawEmail = formData.get("email");
    const rawPassword = formData.get("password");
    const rawName = formData.get("name");
    const email = typeof rawEmail === "string" ? rawEmail.trim() : "";
    const password = typeof rawPassword === "string" ? rawPassword : "";
    const name = typeof rawName === "string" ? rawName.trim() : "";

    try {
      const result =
        mode === "sign-in"
          ? // No callbackURL: the client would also navigate, loading the page twice.
            await authClient.signIn.email({ email, password })
          : await authClient.signUp.email({
              callbackURL,
              email,
              password,
              name,
              timezone: browserTimeZone(),
            });

      if (!mountedRef.current) return;

      if (result.error) {
        setError(
          authErrorMessage(
            result.error,
            mode === "sign-in"
              ? "Email or password is incorrect."
              : "We could not create that account. Try signing in or use a different email.",
          ),
        );
        pendingRef.current = false;
        setIsPending(false);
        return;
      }

      if (
        mode === "sign-in" &&
        result.data &&
        "twoFactorRedirect" in result.data &&
        result.data.twoFactorRedirect
      ) {
        const twoFactorUrl =
          callbackURL && callbackURL !== "/app"
            ? `/two-factor?callbackURL=${encodeURIComponent(callbackURL)}`
            : "/two-factor";
        window.location.replace(twoFactorUrl);
        return;
      }

      window.location.replace(callbackURL);
    } catch {
      pendingRef.current = false;
      if (mountedRef.current) {
        setError(
          mode === "sign-in"
            ? "Sign-in could not be completed. Check your connection and try again."
            : "We could not create that account. Check your connection and try again.",
        );
        setIsPending(false);
      }
    }
  }

  async function handlePasskeySignIn() {
    if (pendingRef.current) return;
    pendingRef.current = true;
    setError(null);
    setIsPending(true);
    try {
      const result = await authClient.signIn.passkey();
      if (!mountedRef.current) return;
      if (result.error) {
        setError(
          authErrorMessage(
            result.error,
            "Passkey sign-in was cancelled or could not be verified.",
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
        setError("Passkey sign-in was cancelled or could not be verified.");
        setIsPending(false);
      }
    }
  }

  return (
    <section className="auth-card" aria-labelledby="auth-title">
      <p className="auth-kicker">Console access</p>
      <h1 id="auth-title">{title ?? labels.title}</h1>
      <p className="auth-intro">
        {intro ??
          "Your sending domains, API keys, and delivery logs stay behind this desk."}
      </p>

      <form method="post" onSubmit={handleSubmit}>
        {mode === "sign-up" ? (
          <div className="field">
            <label htmlFor="name">Name</label>
            <input
              autoComplete="name"
              id="name"
              maxLength={120}
              name="name"
              required
              type="text"
            />
          </div>
        ) : null}

        <div className="field">
          <label htmlFor="email">Email</label>
          <input
            autoComplete={mode === "sign-in" ? "username webauthn" : "email"}
            defaultValue={defaultEmail}
            id="email"
            maxLength={320}
            name="email"
            readOnly={lockEmail}
            required
            type="email"
          />
        </div>

        <div className="field">
          <label htmlFor="password">Password</label>
          <input
            autoComplete={
              mode === "sign-in"
                ? "current-password webauthn"
                : "new-password"
            }
            id="password"
            maxLength={128}
            minLength={8}
            name="password"
            required
            type="password"
          />
          {mode === "sign-up" ? (
            <p className="field-help">Use at least 8 characters.</p>
          ) : null}
        </div>

        {error ? (
          <p className="form-error" role="alert">
            {error}
          </p>
        ) : null}

        <SubmitButton className="btn btn-primary auth-submit" disabled={isPending}>
          {isPending ? labels.pending : labels.submit}
        </SubmitButton>
      </form>

      {mode === "sign-in" ? (
        <>
          <p className="auth-divider" aria-hidden="true">
            or
          </p>
          <button
            className="btn auth-submit"
            disabled={isPending}
            onClick={handlePasskeySignIn}
            type="button"
          >
            Sign in with a passkey
          </button>
        </>
      ) : null}

      {mode === "sign-in" ? (
        <p className="field-help">
          Forgotten your password? A passkey still works. Otherwise ask whoever runs this PaperBoy.
        </p>
      ) : null}

      {mode === "sign-up" || allowSignUp ? (
        <p className="auth-switch">
          {labels.prompt}{" "}
          <Link href={resolvedSwitchHref}>{labels.linkLabel}</Link>
        </p>
      ) : null}
    </section>
  );
}
