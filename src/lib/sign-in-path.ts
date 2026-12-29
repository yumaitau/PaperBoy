import { AsyncLocalStorage } from "node:async_hooks";
import { safeAuthCallbackPath } from "@/lib/organization-invite-access";

const current = new AsyncLocalStorage<{ method: string; url: string }>();

/** Handle a request with what `signInPath` needs to know about it. */
export function runWithRequest<T>(request: { method: string; url: string }, handle: () => T): T {
  return current.run({ method: request.method, url: request.url }, handle);
}

/** On the way back from sign-in: a form was sent, and has gone nowhere. */
export const UNSENT_PARAM = "unsent";

/**
 * Where to send someone who is signed out: the sign-in page, set to return to
 * the page they opened. Downloads are left out, because the browser stays where
 * it is after one and sign-in would never appear to finish.
 */
export function signInPath(): string {
  const request = current.getStore();
  if (!request) return "/sign-in";
  const { pathname, searchParams } = new URL(request.url);
  // Added by the client router to tell its own requests apart.
  searchParams.delete("_rsc");
  if (request.method === "POST") {
    // What the page said about the form before this one no longer holds.
    for (const said of ["error", "queued", "saved", "success"]) searchParams.delete(said);
    searchParams.set(UNSENT_PARAM, "1");
  }
  const search = searchParams.toString();
  const page = safeAuthCallbackPath(search ? `${pathname}?${search}` : pathname);
  return page === "/app" || /\/(?:export|mime|attachments\/[^/]+)$/.test(pathname)
    ? "/sign-in"
    : `/sign-in?callbackURL=${encodeURIComponent(page)}`;
}
