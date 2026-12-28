"use client";

import { useActionState } from "react";
import { SecretReveal } from "@/components/ui/secret-reveal";
import { SubmitButton } from "@/components/ui/submit-button";
import { replaceSecretAction, type ReplaceSecretState } from "./actions";

const initialState: ReplaceSecretState = { error: null, signingSecret: null };

export function ReplaceSecretForm({ url, webhookId }: { url: string; webhookId: string }) {
  const [state, formAction, isPending] = useActionState(replaceSecretAction, initialState);

  return (
    <details className="webhook-address">
      <summary aria-label={`Replace signing secret of ${url}`}>Replace signing secret</summary>
      <p className="webhook-address-help">
        For when somebody else may have it. The old one stops working at once, so until your
        receiver has the new one it refuses events. PaperBoy tries those again for a while, and
        you can send failed ones again here.
      </p>
      <form action={formAction} className="webhook-secret-form">
        <input name="webhookId" type="hidden" value={webhookId} />
        <label className="confirmation-control">
          <input name="confirm" required type="checkbox" value="yes" /> I can give my receiver the
          new secret now
        </label>
        <SubmitButton className="btn btn-danger btn-compact" disabled={isPending}>
          {isPending ? "Replacing…" : "Replace secret"}
        </SubmitButton>
      </form>
      {state.error ? (
        <p className="form-error" role="alert">
          {state.error}
        </p>
      ) : null}
      {state.signingSecret ? (
        <SecretReveal
          belongsTo={url}
          key={state.signingSecret}
          name="signing secret"
          secret={state.signingSecret}
        />
      ) : null}
    </details>
  );
}
