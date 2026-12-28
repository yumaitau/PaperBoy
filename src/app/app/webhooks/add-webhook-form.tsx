"use client";

import { PageOrganization } from "@/components/ui/page-organization";
import { useActionState } from "react";
import { SecretReveal } from "@/components/ui/secret-reveal";
import { SubmitButton } from "@/components/ui/submit-button";
import { addWebhookAction, type AddWebhookState } from "./actions";

const initialState: AddWebhookState = { error: null, signingSecret: null, url: "" };

export function AddWebhookForm({ organizationId }: { organizationId: string }) {
  const [state, formAction, isPending] = useActionState(addWebhookAction, initialState);

  return (
    <>
      <form action={formAction} className="contact-search-form webhook-add-form">
        <PageOrganization id={organizationId} />
        <div className="field">
          <label htmlFor="webhook-url">Endpoint address</label>
          <input
            aria-describedby={state.error ? "webhook-url-error" : undefined}
            aria-invalid={state.error ? true : undefined}
            autoComplete="off"
            defaultValue={state.error ? state.url : ""}
            id="webhook-url"
            maxLength={2048}
            name="url"
            placeholder="https://example.com/webhooks/paperboy"
            required
            type="url"
          />
        </div>
        <SubmitButton className="btn btn-primary" disabled={isPending}>
          {isPending ? "Adding…" : "Add endpoint"}
        </SubmitButton>
      </form>
      {state.error ? (
        <p className="form-error" id="webhook-url-error" role="alert">
          {state.error}
        </p>
      ) : null}
      {state.signingSecret ? (
        <SecretReveal
          belongsTo={state.url}
          key={state.signingSecret}
          name="signing secret"
          secret={state.signingSecret}
        />
      ) : null}
    </>
  );
}
