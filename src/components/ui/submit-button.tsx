"use client";

import { type ComponentProps, useSyncExternalStore } from "react";
import { useFormStatus } from "react-dom";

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

/**
 * The submit button of a form with a server action. It ignores clicks until the
 * last one is answered: two clicks on "Send" would otherwise send twice. Give it
 * `waitForScripts` where that matters most, as the browser by itself does not
 * count clicks either.
 */
export function ActionButton({
  disabled,
  waitForScripts = false,
  ...props
}: ComponentProps<"button"> & { waitForScripts?: boolean }) {
  const { pending } = useFormStatus();
  const starting = !useHydrated() && waitForScripts;
  return (
    <button
      {...props}
      aria-disabled={pending || undefined}
      data-starting={starting ? "" : undefined}
      disabled={disabled || starting}
      onClick={(event) => {
        if (pending) event.preventDefault();
      }}
      type="submit"
    />
  );
}
