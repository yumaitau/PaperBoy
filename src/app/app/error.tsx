"use client";

import { PageError } from "@/components/ui/page-error";

/** A failed console page. The menu around it keeps working. */
export default function ConsoleError({ error }: { error: unknown }) {
  return (
    <section>
      <PageError error={error} />
    </section>
  );
}
