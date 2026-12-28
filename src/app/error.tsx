"use client";

import { PaperboyLogo } from "@/components/brand/paperboy-logo";
import { PageError } from "@/components/ui/page-error";

/** A failed public page, or a console whose menu could not be loaded either. */
export default function PublicError({ error }: { error: unknown }) {
  return (
    <main className="auth-shell">
      <section className="auth-card">
        <PaperboyLogo compact />
        <PageError error={error} />
      </section>
    </main>
  );
}
