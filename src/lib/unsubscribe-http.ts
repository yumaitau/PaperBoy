import { readBoundedBytes } from "@/lib/request-json";
import { unsubscribe, UnsubscribeError } from "@/lib/unsubscribe";
import { UnsubscribeConfigurationError } from "@/lib/unsubscribe-core";

const MAX_ONE_CLICK_BODY_BYTES = 4 * 1024;

function reply(message: string, status: number): Response {
  return new Response(`${message}\n`, {
    headers: {
      "Cache-Control": "no-store",
      "Content-Type": "text/plain; charset=utf-8",
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
    },
    status,
  });
}

/** RFC 8058 requires this exact field, so a stray POST changes nothing. */
async function isOneClickRequest(request: Request): Promise<boolean> {
  try {
    const body = await readBoundedBytes(request, { maxBytes: MAX_ONE_CLICK_BODY_BYTES });
    const form = await new Response(body, {
      headers: { "content-type": request.headers.get("content-type") ?? "" },
    }).formData();
    return form.get("List-Unsubscribe") === "One-Click";
  } catch {
    return false;
  }
}

export async function handleOneClickUnsubscribeRequest(
  request: Request,
  dependencies: { unsubscribe: typeof unsubscribe } = { unsubscribe },
): Promise<Response> {
  const token = new URL(request.url).searchParams.get("token") ?? "";
  if (!(await isOneClickRequest(request))) {
    return reply("Send List-Unsubscribe=One-Click as form data.", 400);
  }
  try {
    await dependencies.unsubscribe({ token });
  } catch (error) {
    if (error instanceof UnsubscribeError) {
      return reply("This unsubscribe link is invalid or no longer available.", 404);
    }
    if (!(error instanceof UnsubscribeConfigurationError)) {
      console.error("PaperBoy one-click unsubscribe failed.");
    }
    // Mailbox providers retry server errors, and an opt-out must not be lost.
    return reply("The request could not be saved. Try again.", 503);
  }
  return reply("You have been unsubscribed.", 200);
}

/** Opening the link must not opt anyone out: security scanners open links too. */
export function redirectToUnsubscribePage(request: Request): Response {
  const url = new URL(request.url);
  const page = new URL("/unsubscribe", url.origin);
  page.searchParams.set("token", url.searchParams.get("token") ?? "");
  return new Response(null, {
    headers: {
      "Cache-Control": "no-store",
      Location: `${page.pathname}${page.search}`,
      "Referrer-Policy": "no-referrer",
    },
    status: 303,
  });
}
