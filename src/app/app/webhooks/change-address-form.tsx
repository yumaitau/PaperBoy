"use client";

import { useActionState, useState } from "react";
import { SubmitButton } from "@/components/ui/submit-button";
import { changeAddressAction, type ChangeAddressState } from "./actions";

const initialState: ChangeAddressState = { error: null, saved: false, url: "" };

export function ChangeAddressForm({ url, webhookId }: { url: string; webhookId: string }) {
  const [state, formAction, isPending] = useActionState(changeAddressAction, initialState);
  // What was said about the last address is not about the one being typed.
  const [edited, setEdited] = useState(false);
  const error = edited ? null : state.error;
  const inputId = `webhook-url-${webhookId}`;

  return (
    <details className="webhook-address">
      <summary aria-label={`Change address of ${url}`}>Change address</summary>
      <form
        action={formAction}
        className="contact-search-form webhook-add-form"
        onSubmit={() => setEdited(false)}
      >
        <input name="webhookId" type="hidden" value={webhookId} />
        <div className="field">
          <label htmlFor={inputId}>Endpoint address</label>
          <input
            aria-describedby={error ? `${inputId}-error ${inputId}-help` : `${inputId}-help`}
            aria-invalid={error ? true : undefined}
            autoComplete="off"
            defaultValue={state.error ? state.url : url}
            id={inputId}
            maxLength={2048}
            name="url"
            onChange={() => setEdited(true)}
            required
            type="url"
          />
        </div>
        <SubmitButton className="btn" disabled={isPending}>
          {isPending ? "Saving…" : "Save address"}
        </SubmitButton>
      </form>
      <p className="webhook-address-help" id={`${inputId}-help`}>
        The signing secret stays the same. Events waiting or being retried go to the new address.
        Failed ones do not, until you send them again.
      </p>
      {error ? (
        <p className="form-error" id={`${inputId}-error`} role="alert">
          {error}
        </p>
      ) : null}
      {state.saved && !edited && !isPending ? (
        <p className="form-success webhook-address-saved" role="status">
          Events now go to {state.url}
        </p>
      ) : null}
    </details>
  );
}
