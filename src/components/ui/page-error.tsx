"use client";

/** Shown in place of a page that failed to load. Reloading asks the server again. */
export function PageError({ error }: { error: unknown }) {
  // The server logs the same number beside the error itself.
  const digest = error instanceof Error && "digest" in error ? error.digest : null;
  return (
    <>
      <h1 className="page-title">This page could not be loaded</h1>
      <p className="page-sub" role="alert">
        Something went wrong on our side, and it may already have passed.
        Nothing you had saved is lost.
      </p>
      {digest ? (
        <p className="field-help page-error-reference">
          If it keeps happening, give the operator this reference:{" "}
          <code>{String(digest)}</code>
        </p>
      ) : null}
      <button
        className="btn btn-primary"
        onClick={() => window.location.reload()}
        type="button"
      >
        Try again
      </button>
    </>
  );
}
