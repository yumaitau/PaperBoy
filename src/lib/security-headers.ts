const BASELINE_SECURITY_HEADERS: ReadonlyArray<readonly [string, string]> = [
  ["X-Content-Type-Options", "nosniff"],
  ["X-Frame-Options", "DENY"],
  [
    "Permissions-Policy",
    "camera=(), geolocation=(), microphone=(), payment=(), usb=()",
  ],
];

const HSTS_HEADER = "max-age=31536000; includeSubDomains";

const TOKEN_PATH_PREFIXES = [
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

/**
 * Of those, the ones with a form. Without any referrer a browser sends the form with
 * the origin "null" if somebody is faster than the page's scripts, and is refused as
 * a stranger. Other sites learn nothing with this one either.
 */
const FORM_PATH_PREFIXES = ["/invite/", "/unsubscribe"];

function isTokenBearingPath(pathname: string): boolean {
  return hasPrefix(pathname, TOKEN_PATH_PREFIXES);
}

function hasPrefix(pathname: string, prefixes: readonly string[]): boolean {
  return prefixes.some(
    (prefix) =>
      pathname === prefix ||
      pathname.startsWith(prefix.endsWith("/") ? prefix : `${prefix}/`),
  );
}

/**
 * What a page may load and run. Scripts come from PaperBoy, and one written into
 * the page itself runs only with the code made for this one response, so a script
 * that got into a page by any other way does nothing. Pictures, styles, and fonts from elsewhere stay
 * allowed for the frames that preview emails, which inherit this policy and have
 * a stricter one of their own.
 */
function contentSecurityPolicy(nonce: string): string {
  return [
    "default-src 'self'",
    `script-src 'self' 'nonce-${nonce}'`,
    "style-src 'self' 'unsafe-inline' https: http:",
    "font-src 'self' data: https: http:",
    "img-src 'self' data: blob: https: http:",
    "connect-src 'self'",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join("; ");
}

/**
 * The request with a policy of its own, from which the framework takes the code
 * to put on its scripts. One that the client sent is replaced.
 */
export function withContentSecurityPolicy(request: Request): Request {
  const nonce = Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString("base64");
  const headers = new Headers(request.headers);
  headers.set("Content-Security-Policy", contentSecurityPolicy(nonce));
  return new Request(request, { headers });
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
  const policy = request.headers.get("Content-Security-Policy");
  if (
    policy &&
    !headers.has("Content-Security-Policy") &&
    headers.get("Content-Type")?.startsWith("text/html")
  ) {
    headers.set("Content-Security-Policy", policy);
  }
  const tokenBearing = Boolean(parsedUrl && isTokenBearingPath(parsedUrl.pathname));
  if (!headers.has("Referrer-Policy")) {
    headers.set(
      "Referrer-Policy",
      !tokenBearing
        ? "strict-origin-when-cross-origin"
        : hasPrefix(parsedUrl!.pathname, FORM_PATH_PREFIXES)
          ? "same-origin"
          : "no-referrer",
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
