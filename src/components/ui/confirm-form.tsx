"use client";

import type { ReactNode } from "react";
import { useHydrated } from "@/components/ui/submit-button";

/**
 * A form for something that cannot be undone. It asks before it is sent, so it
 * stays off until the scripts that ask are running.
 */
export function ConfirmForm({
  action,
  children,
  className,
  message,
}: {
  action: (formData: FormData) => Promise<void>;
  children: ReactNode;
  className?: string;
  message: string;
}) {
  const hydrated = useHydrated();
  return (
    <form
      action={action}
      className={className}
      onSubmit={(event) => {
        if (!window.confirm(message)) event.preventDefault();
      }}
    >
      <fieldset
        className="confirm-fields"
        role="none"
        data-starting={hydrated ? undefined : ""}
        disabled={!hydrated}
      >
        {children}
      </fieldset>
    </form>
  );
}
