"use client";

import { PageOrganization } from "@/components/ui/page-organization";
import { useActionState } from "react";
import { SecretReveal } from "@/components/ui/secret-reveal";
import { API_KEY_TTL_OPTIONS } from "@/lib/api-key-ttl";
import {
  createApiKeyAction,
  type CreateApiKeyState,
} from "./actions";

const initialState: CreateApiKeyState = {
  display: null,
  error: null,
  rawKey: null,
};

export function ApiKeyForm({ organizationId }: { organizationId: string }) {
  const [state, formAction, isPending] = useActionState(
    createApiKeyAction,
    initialState,
  );

  return (
    <>
      <form action={formAction} className="api-key-form">
        <PageOrganization id={organizationId} />
        <div className="field">
          <label htmlFor="key-name">Key name</label>
          <input
            autoComplete="off"
            id="key-name"
            maxLength={80}
            name="name"
            placeholder="Automation"
            required
            type="text"
          />
        </div>
        <div className="field">
          <label htmlFor="key-environment">Mail it sends</label>
          <select defaultValue="live" id="key-environment" name="environment">
            <option value="live">Live: goes to people</option>
            <option value="test">Test: never leaves PaperBoy</option>
          </select>
        </div>
        <div className="field">
          <label htmlFor="key-ttl">Expires</label>
          <select defaultValue="never" id="key-ttl" name="ttl">
            {API_KEY_TTL_OPTIONS.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </select>
        </div>
        <button className="btn btn-primary" disabled={isPending} type="submit">
          {isPending ? "Creating…" : "Create API key"}
        </button>
      </form>

      {state.error ? (
        <p className="form-error" role="alert">
          {state.error}
        </p>
      ) : null}
      {state.rawKey ? (
        <SecretReveal key={state.rawKey} name="key" secret={state.rawKey} />
      ) : null}
    </>
  );
}
