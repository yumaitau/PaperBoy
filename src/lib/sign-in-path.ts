import { AsyncLocalStorage } from "node:async_hooks";
import { safeAuthCallbackPath } from "@/lib/organization-invite-access";

const requestUrl = new AsyncLocalStorage<string>();

/** Handle a request with its address available to `signInPath`. */
export function runWithRequestUrl<T>(url: string, handle: () => T): T {
  return requestUrl.run(url, handle);
}

/**
 * Where to send someone who is signed out: the sign-in page, set to return to
 * the page they opened. Downloads are left out, because the browser stays where
 * it is after one and sign-in would never appear to finish.
 */
export function signInPath(): string {
  const url = requestUrl.getStore();
  if (!url) return "/sign-in";
  const { pathname, searchParams } = new URL(url);
  // Added by the client router to tell its own requests apart.
  searchParams.delete("_rsc");
  const search = searchParams.toString();
  const page = safeAuthCallbackPath(search ? `${pathname}?${search}` : pathname);
  return page === "/app" || /\/(?:export|mime|attachments\/[^/]+)$/.test(pathname)
    ? "/sign-in"
    : `/sign-in?callbackURL=${encodeURIComponent(page)}`;
}
