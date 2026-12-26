"use client";

import { type ComponentProps, useSyncExternalStore } from "react";

const subscribe = () => () => undefined;

/** False on the server and until the page's scripts are running. */
export function useHydrated(): boolean {
  return useSyncExternalStore(subscribe, () => true, () => false);
}

/**
 * The submit button of a form that only scripts can send. It stays off until
 * they are running: the browser would otherwise send the form by itself, losing
 * what was typed or putting a password in the address.
 */
export function SubmitButton({ disabled, ...props }: ComponentProps<"button">) {
  const hydrated = useHydrated();
  return (
    <button
      {...props}
      data-starting={hydrated ? undefined : ""}
      disabled={disabled || !hydrated}
      type="submit"
    />
  );
}
