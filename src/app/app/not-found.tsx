import type { Metadata } from "next";
import Link from "next/link";

export const metadata: Metadata = {
  title: "Not found · PaperBoy",
};

export default function ConsoleNotFound() {
  return (
    <section>
      <h1 className="page-title">Not found</h1>
      <p className="page-sub">
        It may have been deleted, or it may belong to another organisation. If
        you are in more than one, switch on the{" "}
        <Link href="/app/organization">Organisation</Link> page and open the
        link again.
      </p>
      <Link className="btn btn-primary" href="/app">
        Go to the overview
      </Link>
    </section>
  );
}
