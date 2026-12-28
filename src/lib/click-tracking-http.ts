import { isTrackableUrl } from "@/lib/click-tracking-core";

export async function handleClickTrackingRedirectRequest(
  input: { messageId: string; signature: string; targetUrl: string | null },
  dependencies: {
    record: (input: {
      messageId: string;
      signature: string;
      targetUrl: string;
    }) => Promise<boolean>;
  },
): Promise<Response> {
  const fallback = new Response("That tracking link is no longer valid.", {
    headers: {
      "Cache-Control": "no-store",
      "Content-Type": "text/plain; charset=utf-8",
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
    },
    status: 404,
  });
  if (!input.targetUrl || !isTrackableUrl(input.targetUrl)) return fallback;
  let location: string;
  try {
    location = new URL(input.targetUrl).toString();
  } catch {
    return fallback;
  }
  let recorded = false;
  try {
    recorded = await dependencies.record({
      messageId: input.messageId,
      signature: input.signature,
      targetUrl: input.targetUrl,
    });
  } catch {
    console.error("PaperBoy could not record a click-tracking request.");
    return fallback;
  }
  if (!recorded) return fallback;
  return new Response(null, {
    headers: {
      "Cache-Control": "no-store",
      Location: location,
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
    },
    status: 302,
  });
}
