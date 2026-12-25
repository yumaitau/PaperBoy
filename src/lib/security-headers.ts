const BASELINE_SECURITY_HEADERS: ReadonlyArray<readonly [string, string]> = [
  ["X-Content-Type-Options", "nosniff"],
  ["X-Frame-Options", "DENY"],
  [
    "Permissions-Policy",
    "camera=(), geolocation=(), microphone=(), payment=(), usb=()",
  ],
];

const HSTS_HEADER = "max-age=31536000; includeSubDomains";

const NO_REFERRER_PATH_PREFIXES = [
  "/share/",
  "/invite/",
  "/unsubscribe",
  "/api/v1/attachments/download",
  "/api/v1/shared/",
  "/o/",
  "/c/",
] as const;

function requestUrl(request: Request): URL | null {
  try {
    return new URL(request.url);
  } catch {
    return null;
  }
}

function isTokenBearingPath(pathname: string): boolean {
  return NO_REFERRER_PATH_PREFIXES.some(
    (prefix) =>
      pathname === prefix ||
      pathname.startsWith(prefix.endsWith("/") ? prefix : `${prefix}/`),
  );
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

  const parsedUrl = requestUrl(request);
  const headers = new Headers(response.headers);
  for (const [name, value] of BASELINE_SECURITY_HEADERS) {
    if (!headers.has(name)) {
      headers.set(name, value);
    }
  }
  const tokenBearing = Boolean(parsedUrl && isTokenBearingPath(parsedUrl.pathname));
  if (!headers.has("Referrer-Policy")) {
    headers.set(
      "Referrer-Policy",
      tokenBearing ? "no-referrer" : "strict-origin-when-cross-origin",
    );
  }
  if (tokenBearing && !headers.has("Cache-Control")) {
    headers.set("Cache-Control", "no-store");
  }
  if (parsedUrl?.protocol === "https:" && !headers.has("Strict-Transport-Security")) {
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
