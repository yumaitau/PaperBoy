"use client";

import type { ReactNode } from "react";

/** A form for something that cannot be undone. It asks before it is sent. */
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
  return (
    <form
      action={action}
      className={className}
      onSubmit={(event) => {
        if (!window.confirm(message)) event.preventDefault();
      }}
    >
      {children}
    </form>
  );
}
