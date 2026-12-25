const BASELINE_SECURITY_HEADERS: ReadonlyArray<readonly [string, string]> = [
  ["X-Content-Type-Options", "nosniff"],
  ["X-Frame-Options", "DENY"],
  ["Referrer-Policy", "strict-origin-when-cross-origin"],
  [
    "Permissions-Policy",
    "camera=(), geolocation=(), microphone=(), payment=(), usb=()",
  ],
];

const HSTS_HEADER = "max-age=31536000; includeSubDomains";

function isHttpsRequest(request: Request): boolean {
  try {
    return new URL(request.url).protocol === "https:";
  } catch {
    return false;
  }
}

/**
 * Attach baseline browser-hardening response headers without overwriting
 * stricter headers explicitly set by an individual route handler.
 */
export function withSecurityHeaders(
  request: Request,
  response: Response,
): Response {
  if (
    response.status === 101 ||
    ("webSocket" in response &&
      (response as Response & { webSocket?: unknown }).webSocket != null)
  ) {
    return response;
  }

  const headers = new Headers(response.headers);
  for (const [name, value] of BASELINE_SECURITY_HEADERS) {
    if (!headers.has(name)) {
      headers.set(name, value);
    }
  }
  if (isHttpsRequest(request) && !headers.has("Strict-Transport-Security")) {
    headers.set("Strict-Transport-Security", HSTS_HEADER);
  }

  const body =
    response.status === 204 ||
    response.status === 205 ||
    response.status === 304
      ? null
      : response.body;

  return new Response(body, {
    headers,
    status: response.status,
    statusText: response.statusText,
  });
}
