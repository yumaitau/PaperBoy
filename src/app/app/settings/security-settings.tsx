"use client";

import { getAuthenticatorName } from "@better-auth/passkey";
import QRCode from "react-qr-code";
import { type FormEvent, useEffect, useRef, useState } from "react";
import { SubmitButton } from "@/components/ui/submit-button";
import { authClient } from "@/lib/auth-client";
import { authErrorMessage } from "@/lib/auth-errors";
import { formatDateTime } from "@/lib/time";

type PasskeyRecord = {
  aaguid?: string | null;
  backedUp: boolean;
  createdAt: Date | string;
  deviceType: string;
  id: string;
  name?: string | null;
};

type TotpEnrollment = {
  backupCodes: string[];
  totpURI: string;
};

/** The key to type into an authenticator app, in the groups of four they show. */
function setupKey(totpURI: string): string {
  const secret = new URL(totpURI).searchParams.get("secret") ?? "";
  return secret.match(/.{1,4}/g)?.join(" ") ?? "";
}

function password(form: FormData): string {
  const value = form.get("password");
  return typeof value === "string" ? value : "";
}

export function SecuritySettings({
  initialPasskeys,
  initialTwoFactorEnabled,
  passkeyOrigin,
  timeZone,
}: {
  initialPasskeys: PasskeyRecord[];
  initialTwoFactorEnabled: boolean;
  passkeyOrigin: string;
  timeZone: string;
}) {
  const [backupCodes, setBackupCodes] = useState<string[]>([]);
  const [enrollment, setEnrollment] = useState<TotpEnrollment | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [isPending, setIsPending] = useState(false);
  const [passkeys, setPasskeys] = useState<PasskeyRecord[]>(initialPasskeys);
  const [status, setStatus] = useState<string | null>(null);
  const [twoFactorEnabled, setTwoFactorEnabled] = useState(
    initialTwoFactorEnabled,
  );
  const mountedRef = useRef(true);
  const pendingRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  function begin(): boolean {
    if (pendingRef.current) return false;
    pendingRef.current = true;
    setError(null);
    setStatus(null);
    setIsPending(true);
    return true;
  }

  function finish() {
    pendingRef.current = false;
    if (mountedRef.current) {
      setIsPending(false);
    }
  }

  async function changePassword(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!begin()) return;
    const formElement = event.currentTarget;
    const form = new FormData(formElement);
    const rawCurrent = form.get("currentPassword");
    const rawNew = form.get("newPassword");
    const rawConfirm = form.get("confirmPassword");
    const currentPassword = typeof rawCurrent === "string" ? rawCurrent : "";
    const newPassword = typeof rawNew === "string" ? rawNew : "";
    const confirmation = typeof rawConfirm === "string" ? rawConfirm : "";

    if (newPassword !== confirmation) {
      setError("New password and confirmation do not match.");
      finish();
      return;
    }

    try {
      const result = await authClient.changePassword({
        currentPassword,
        newPassword,
        revokeOtherSessions: true,
      });
      if (!mountedRef.current) return;
      if (result.error) {
        setError(
          authErrorMessage(
            result.error,
            "Password could not be changed. Check your current password and ensure the new password meets requirements.",
          ),
        );
        return;
      }

      formElement.reset();
      setStatus("Password changed. Other signed-in devices were signed out.");
    } catch {
      if (mountedRef.current) {
        setError("Password could not be changed. Check your connection and try again.");
      }
    } finally {
      finish();
    }
  }

  async function enableTwoFactor(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!begin()) return;
    const formElement = event.currentTarget;
    const form = new FormData(formElement);
    try {
      const result = await authClient.twoFactor.enable({
        issuer: "PaperBoy",
        method: "totp",
        password: password(form),
      });
      if (!mountedRef.current) return;
      if (result.error || result.data?.method !== "totp") {
        setError(
          authErrorMessage(
            result.error ?? {},
            "Two-factor setup could not start. Check your password.",
          ),
        );
        return;
      }
      formElement.reset();
      setEnrollment({
        backupCodes: result.data.backupCodes ?? [],
        totpURI: result.data.totpURI,
      });
      setBackupCodes(result.data.backupCodes ?? []);
      setStatus("Scan the QR code, then verify one authenticator code.");
    } catch {
      if (mountedRef.current) {
        setError("Two-factor setup could not start. Check your connection and try again.");
      }
    } finally {
      finish();
    }
  }

  async function confirmTwoFactor(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!begin()) return;
    const formElement = event.currentTarget;
    const form = new FormData(formElement);
    const rawCode = form.get("code");
    const code = typeof rawCode === "string" ? rawCode.replace(/\s/g, "") : "";
    try {
      const result = await authClient.twoFactor.verifyTotp({
        code,
        trustDevice: false,
      });
      if (!mountedRef.current) return;
      if (result.error) {
        setError(
          authErrorMessage(
            result.error,
            "That authenticator code is invalid or expired.",
          ),
        );
        return;
      }
      formElement.reset();
      setEnrollment(null);
      setTwoFactorEnabled(true);
      setStatus("Two-factor authentication is enabled. Save the recovery codes now.");
    } catch {
      if (mountedRef.current) {
        setError("Authenticator verification failed. Check your connection and try again.");
      }
    } finally {
      finish();
    }
  }

  async function disableTwoFactor(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!begin()) return;
    const formElement = event.currentTarget;
    const form = new FormData(formElement);
    try {
      const result = await authClient.twoFactor.disable({
        password: password(form),
      });
      if (!mountedRef.current) return;
      if (result.error) {
        setError(
          authErrorMessage(
            result.error,
            "Two-factor authentication could not be disabled. Check your password.",
          ),
        );
        return;
      }
      formElement.reset();
      setBackupCodes([]);
      setEnrollment(null);
      setTwoFactorEnabled(false);
      setStatus("Two-factor authentication is disabled.");
    } catch {
      if (mountedRef.current) {
        setError("Two-factor authentication could not be disabled. Check your connection and try again.");
      }
    } finally {
      finish();
    }
  }

  async function regenerateBackupCodes(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!begin()) return;
    const formElement = event.currentTarget;
    const form = new FormData(formElement);
    try {
      const result = await authClient.twoFactor.generateBackupCodes({
        password: password(form),
      });
      if (!mountedRef.current) return;
      if (result.error) {
        setError(
          authErrorMessage(
            result.error,
            "Recovery codes could not be regenerated. Check your password.",
          ),
        );
        return;
      }
      formElement.reset();
      setBackupCodes(result.data?.backupCodes ?? []);
      setStatus("Old recovery codes are invalid. Save this new set now.");
    } catch {
      if (mountedRef.current) {
        setError("Recovery codes could not be regenerated. Check your connection and try again.");
      }
    } finally {
      finish();
    }
  }

  async function addPasskey(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!begin()) return;
    const formElement = event.currentTarget;
    const form = new FormData(formElement);
    const rawName = form.get("name");
    const passkeyName = typeof rawName === "string" ? rawName.trim() : "";
    try {
      const result = await authClient.passkey.addPasskey({
        name: passkeyName || undefined,
      });
      if (!mountedRef.current) return;
      if (result.error) {
        setError(
          authErrorMessage(
            result.error,
            "Passkey registration was cancelled or could not be verified.",
          ),
        );
        return;
      }
      formElement.reset();
      if (result.data) setPasskeys((current) => [...current, result.data]);
      setStatus("Passkey added. You can use it from the sign-in page.");
    } catch {
      if (mountedRef.current) {
        setError("Passkey registration was cancelled or could not be verified.");
      }
    } finally {
      finish();
    }
  }

  async function deletePasskey(passkey: PasskeyRecord) {
    if (pendingRef.current) return;
    const label =
      passkey.name || getAuthenticatorName(passkey.aaguid) || "this passkey";
    if (!window.confirm(`Delete ${label}? This cannot be undone.`)) return;
    if (!begin()) return;
    try {
      const result = await authClient.passkey.deletePasskey({ id: passkey.id });
      if (!mountedRef.current) return;
      if (result.error) {
        setError(
          authErrorMessage(
            result.error,
            "The passkey could not be deleted.",
          ),
        );
        return;
      }
      setPasskeys((current) => current.filter((item) => item.id !== passkey.id));
      setStatus("Passkey deleted.");
    } catch {
      if (mountedRef.current) {
        setError("The passkey could not be deleted. Check your connection and try again.");
      }
    } finally {
      finish();
    }
  }

  async function copyBackupCodes() {
    if (!begin()) return;
    try {
      await navigator.clipboard.writeText(backupCodes.join("\n"));
      if (mountedRef.current) {
        setStatus("Recovery codes copied. Store them somewhere secure.");
      }
    } catch {
      if (mountedRef.current) {
        setError("Recovery codes could not be copied. Select and save them manually.");
      }
    } finally {
      finish();
    }
  }

  return (
    <div className="security-stack">
      {error ? (
        <p className="form-error" role="alert">
          {error}
        </p>
      ) : null}
      {status ? (
        <p className="form-success" role="status">
          {status}
        </p>
      ) : null}

      <section className="security-section" aria-labelledby="password-heading">
        <h3 id="password-heading">Password</h3>
        <p>Change your password and sign out every other active session.</p>
        <form className="settings-form" method="post" onSubmit={changePassword}>
          <div className="field">
            <label htmlFor="password-current">Current password</label>
            <input
              autoComplete="current-password"
              id="password-current"
              maxLength={128}
              name="currentPassword"
              required
              type="password"
            />
          </div>
          <div className="field">
            <label htmlFor="password-new">New password</label>
            <input
              autoComplete="new-password"
              id="password-new"
              maxLength={128}
              minLength={8}
              name="newPassword"
              required
              type="password"
            />
          </div>
          <div className="field">
            <label htmlFor="password-confirm">Confirm new password</label>
            <input
              autoComplete="new-password"
              id="password-confirm"
              maxLength={128}
              minLength={8}
              name="confirmPassword"
              required
              type="password"
            />
          </div>
          <SubmitButton className="btn btn-primary" disabled={isPending}>
            Change password
          </SubmitButton>
        </form>
      </section>

      <section className="security-section" aria-labelledby="mfa-heading">
        <h3 id="mfa-heading">Authenticator MFA</h3>
        <p>
          Password sign-in requires a rotating authenticator code when enabled.
          Five failed challenges lock the account for 15 minutes.
        </p>

        {!twoFactorEnabled && !enrollment ? (
          <form className="settings-form" method="post" onSubmit={enableTwoFactor}>
            <div className="field">
              <label htmlFor="mfa-enable-password">Current password</label>
              <input
                autoComplete="current-password"
                id="mfa-enable-password"
                maxLength={128}
                name="password"
                required
                type="password"
              />
            </div>
            <SubmitButton className="btn btn-primary" disabled={isPending}>
              Set up authenticator MFA
            </SubmitButton>
          </form>
        ) : null}

        {enrollment ? (
          <div className="totp-enrollment">
            <div className="qr-code" aria-label="Authenticator setup QR code">
              <QRCode size={184} value={enrollment.totpURI} />
            </div>
            <details>
              <summary>Can’t scan the QR code?</summary>
              <p>Enter this key in your authenticator app, as a time-based key:</p>
              <code className="secret-uri">{setupKey(enrollment.totpURI)}</code>
            </details>
            <form className="settings-form" method="post" onSubmit={confirmTwoFactor}>
              <div className="field">
                <label htmlFor="mfa-confirm-code">Six-digit code</label>
                <input
                  autoComplete="one-time-code"
                  id="mfa-confirm-code"
                  inputMode="numeric"
                  maxLength={7}
                  minLength={6}
                  name="code"
                  pattern="[0-9]{3} ?[0-9]{3}"
                  required
                  type="text"
                />
              </div>
              <SubmitButton className="btn btn-primary" disabled={isPending}>
                Verify and enable
              </SubmitButton>
            </form>
          </div>
        ) : null}

        {twoFactorEnabled ? (
          <div className="security-actions">
            <p><span className="pill">Enabled</span></p>
            <form className="settings-form" method="post" onSubmit={regenerateBackupCodes}>
              <div className="field">
                <label htmlFor="mfa-backup-password">Current password</label>
                <input
                  autoComplete="current-password"
                  id="mfa-backup-password"
                  maxLength={128}
                  name="password"
                  required
                  type="password"
                />
              </div>
              <SubmitButton className="btn" disabled={isPending}>
                Generate new recovery codes
              </SubmitButton>
            </form>
            <form className="settings-form" method="post" onSubmit={disableTwoFactor}>
              <div className="field">
                <label htmlFor="mfa-disable-password">Current password</label>
                <input
                  autoComplete="current-password"
                  id="mfa-disable-password"
                  maxLength={128}
                  name="password"
                  required
                  type="password"
                />
              </div>
              <SubmitButton className="btn btn-danger" disabled={isPending}>
                Disable MFA
              </SubmitButton>
            </form>
          </div>
        ) : null}

        {backupCodes.length > 0 ? (
          <div className="backup-codes" role="region" aria-label="Recovery codes">
            <p><strong>Recovery codes</strong> — each works once.</p>
            <ul>
              {backupCodes.map((code) => <li key={code}><code>{code}</code></li>)}
            </ul>
            <button
              className="btn"
              disabled={isPending}
              onClick={copyBackupCodes}
              type="button"
            >
              Copy recovery codes
            </button>
          </div>
        ) : null}
      </section>

      <section className="security-section" aria-labelledby="passkeys-heading">
        <h3 id="passkeys-heading">Passkeys</h3>
        <p>
          Passkeys provide phishing-resistant sign-in using your device,
          password manager, or hardware security key. They work only at
          <span className="inline-url"> {passkeyOrigin}</span>.
        </p>
        <form className="settings-form" method="post" onSubmit={addPasskey}>
          <div className="field">
            <label htmlFor="passkey-name">Passkey name</label>
            <input
              id="passkey-name"
              maxLength={120}
              name="name"
              placeholder="Work MacBook"
              type="text"
            />
          </div>
          <SubmitButton className="btn btn-primary" disabled={isPending}>
            Add passkey
          </SubmitButton>
        </form>

        {passkeys.length === 0 ? (
          <p className="passkey-empty">No passkeys enrolled.</p>
        ) : (
          <ul className="passkey-list">
            {passkeys.map((passkey) => {
              const label =
                passkey.name ||
                getAuthenticatorName(passkey.aaguid) ||
                "Passkey";
              return (
                <li key={passkey.id}>
                  <div>
                    <strong>{label}</strong>
                    <p>
                      Added {formatDateTime(passkey.createdAt, timeZone)}
                      {passkey.backedUp ? " · synced" : " · device-bound"}
                    </p>
                  </div>
                  <button
                    aria-label={`Delete ${label}`}
                    className="btn btn-danger"
                    disabled={isPending}
                    onClick={() => deletePasskey(passkey)}
                    type="button"
                  >
                    Delete
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </section>
    </div>
  );
}
