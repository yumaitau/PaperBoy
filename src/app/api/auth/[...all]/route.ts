import { toNextJsHandler } from "better-auth/next-js";
import { auth } from "@/lib/auth";
import { readBoundedBytes, requestJsonErrorResponse } from "@/lib/request-json";

const handlers = toNextJsHandler(auth);

/** Plenty for a form or a passkey. The library itself reads a request of any size. */
const MAX_AUTH_BODY_BYTES = 64 * 1024;

export const GET = handlers.GET;

export async function POST(request: Request): Promise<Response> {
  if (!request.body) return handlers.POST(request);
  let body: Uint8Array<ArrayBuffer>;
  try {
    body = await readBoundedBytes(request, { maxBytes: MAX_AUTH_BODY_BYTES });
  } catch (error) {
    return requestJsonErrorResponse(error);
  }
  // On Workers this is the framework's own kind of request, which cannot be copied whole.
  return handlers.POST(
    new Request(request.url, { body, headers: request.headers, method: request.method }),
  );
}
