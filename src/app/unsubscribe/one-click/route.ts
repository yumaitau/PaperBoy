import {
  handleOneClickUnsubscribeRequest,
  redirectToUnsubscribePage,
} from "@/lib/unsubscribe-http";

/** The mailbox provider's "Unsubscribe" button (RFC 8058). */
export function POST(request: Request) {
  return handleOneClickUnsubscribeRequest(request);
}

/** Mail clients without one-click support open the same link in a browser. */
export function GET(request: Request) {
  return redirectToUnsubscribePage(request);
}
