import type { Metadata } from "next";
import Link from "next/link";
import { PaperboyLogo } from "@/components/brand/paperboy-logo";

export const metadata: Metadata = {
  title: "Page not found · PaperBoy",
};

export default function NotFound() {
  return (
    <main className="auth-shell">
      <section className="auth-card">
        <PaperboyLogo compact />
        <h1>Page not found</h1>
        <p className="auth-intro">
          The address may be mistyped, or the page may have been removed.
        </p>
        <Link className="btn btn-primary auth-submit" href="/app">
          Go to PaperBoy
        </Link>
      </section>
    </main>
  );
}
