import type { TxtResolver } from "@/lib/domain-core";

/**
 * TXT lookups over DNS-over-HTTPS (JSON API). Workers have no `node:dns`, so
 * domain verification resolves through Cloudflare's public resolver.
 *
 * Errors carry the same `code` values `node:dns` used (ENOTFOUND, ENODATA,
 * ESERVFAIL, ...), so `checkDomainDnsRecord` classifies them unchanged.
 */
export const DEFAULT_DOH_ENDPOINT = "https://cloudflare-dns.com/dns-query";

const TXT_TYPE = 16;
const DOH_TIMEOUT_MS = 10_000;
const MAX_DOH_RESPONSE_BYTES = 256 * 1024;

// DNS RCODEs from RFC 1035 / 6895 mapped to node:dns error codes.
const RCODE_ERRORS: Record<number, string> = {
  1: "EFORMERR",
  2: "ESERVFAIL",
  3: "ENOTFOUND",
  4: "ENOTIMP",
  5: "EREFUSED",
};

export class DnsLookupError extends Error {
  constructor(
    readonly code: string,
    readonly hostname: string,
  ) {
    super(`${code} ${hostname}`);
    this.name = "DnsLookupError";
  }
}

type DohAnswer = { data?: unknown; type?: unknown };
type DohResponse = { Answer?: unknown; Status?: unknown };

/**
 * Split one TXT RDATA presentation string into its character-strings, e.g.
 * `"v=spf1 " "mx ~all"` -> ["v=spf1 ", "mx ~all"]. Handles `\"`, `\\` and
 * `\DDD` escapes. Unquoted data is returned as a single chunk.
 */
export function parseTxtData(data: string): string[] {
  const trimmed = data.trim();
  if (!trimmed.startsWith('"')) return [trimmed];

  const chunks: string[] = [];
  let index = 0;
  while (index < trimmed.length) {
    while (trimmed[index] === " " || trimmed[index] === "\t") index++;
    if (index >= trimmed.length) break;
    if (trimmed[index] !== '"') {
      // Malformed tail: keep it verbatim rather than dropping data.
      chunks.push(trimmed.slice(index));
      break;
    }
    index++;
    const bytes: number[] = [];
    let closed = false;
    while (index < trimmed.length) {
      const char = trimmed[index];
      if (char === '"') {
        index++;
        closed = true;
        break;
      }
      if (char === "\\" && index + 1 < trimmed.length) {
        const decimal = /^\d{3}/.exec(trimmed.slice(index + 1, index + 4));
        if (decimal) {
          const octet = Number(decimal[0]);
          if (octet <= 255) {
            bytes.push(octet);
            index += 4;
            continue;
          }
        }
        const escapedCodePoint = trimmed.codePointAt(index + 1)!;
        const escapedStep = escapedCodePoint > 0xffff ? 2 : 1;
        bytes.push(...Buffer.from(String.fromCodePoint(escapedCodePoint), "utf8"));
        index += 1 + escapedStep;
        continue;
      }
      const codePoint = trimmed.codePointAt(index)!;
      const step = codePoint > 0xffff ? 2 : 1;
      bytes.push(...Buffer.from(String.fromCodePoint(codePoint), "utf8"));
      index += step;
    }
    chunks.push(Buffer.from(bytes).toString("utf8"));
    if (!closed) break;
  }
  return chunks;
}

async function readBoundedDohJson(
  response: Response,
  hostname: string,
): Promise<DohResponse> {
  const contentLength = response.headers?.get("content-length")?.trim();
  if (contentLength && /^\d+$/.test(contentLength)) {
    const declared = Number(contentLength);
    if (!Number.isFinite(declared) || declared > MAX_DOH_RESPONSE_BYTES) {
      await response.body?.cancel().catch(() => undefined);
      throw new DnsLookupError("EBADRESP", hostname);
    }
  }

  if (!response.body) {
    try {
      if (typeof response.text === "function") {
        const text = await response.text();
        if (new TextEncoder().encode(text).byteLength > MAX_DOH_RESPONSE_BYTES) {
          throw new DnsLookupError("EBADRESP", hostname);
        }
        return JSON.parse(text) as DohResponse;
      }
      return (await response.json()) as DohResponse;
    } catch (error) {
      if (error instanceof DnsLookupError) throw error;
      throw new DnsLookupError("EBADRESP", hostname);
    }
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > MAX_DOH_RESPONSE_BYTES) {
        await reader.cancel("DoH response exceeds size limit.").catch(() => undefined);
        throw new DnsLookupError("EBADRESP", hostname);
      }
      chunks.push(value);
    }
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    if (error instanceof DnsLookupError) throw error;
    throw new DnsLookupError("EBADRESP", hostname);
  } finally {
    reader.releaseLock();
  }

  try {
    const combined = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      combined.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(combined),
    ) as DohResponse;
  } catch {
    throw new DnsLookupError("EBADRESP", hostname);
  }
}

/** Create a TXT resolver backed by a DoH JSON endpoint. `fetch` is injectable for tests. */
export function createDohTxtResolver(
  options: {
    endpoint?: string;
    fetch?: typeof fetch;
    timeoutMs?: number;
  } = {},
): TxtResolver {
  const endpoint = options.endpoint ?? DEFAULT_DOH_ENDPOINT;
  if (
    typeof endpoint !== "string" ||
    endpoint.length === 0 ||
    endpoint !== endpoint.trim() ||
    /[\u0000-\u001f\u007f]/.test(endpoint)
  ) {
    throw new TypeError("DoH endpoint must be a valid HTTP(S) URL.");
  }
  let parsedEndpoint: URL;
  try {
    parsedEndpoint = new URL(endpoint);
  } catch {
    throw new TypeError("DoH endpoint must be a valid HTTP(S) URL.");
  }
  if (
    (parsedEndpoint.protocol !== "https:" && parsedEndpoint.protocol !== "http:") ||
    !parsedEndpoint.hostname ||
    parsedEndpoint.username ||
    parsedEndpoint.password ||
    parsedEndpoint.search ||
    parsedEndpoint.hash
  ) {
    throw new TypeError(
      "DoH endpoint must be an HTTP(S) URL without credentials, query, or fragment.",
    );
  }

  const fetchImpl = options.fetch ?? ((input, init) => fetch(input, init));
  const timeoutMs = options.timeoutMs ?? DOH_TIMEOUT_MS;
  if (
    typeof timeoutMs !== "number" ||
    !Number.isSafeInteger(timeoutMs) ||
    timeoutMs < 1 ||
    timeoutMs > 300_000
  ) {
    throw new TypeError("DoH timeoutMs must be an integer between 1 and 300000.");
  }

  return async (hostname: string) => {
    if (
      typeof hostname !== "string" ||
      hostname.length === 0 ||
      hostname.length > 253 ||
      /[\s\u0000-\u001f\u007f]/.test(hostname)
    ) {
      throw new DnsLookupError("ENOTFOUND", String(hostname));
    }
    const url = new URL(parsedEndpoint.toString());
    url.searchParams.set("name", hostname);
    url.searchParams.set("type", "TXT");

    let response: Response;
    try {
      response = await fetchImpl(url.toString(), {
        headers: { accept: "application/dns-json" },
        // Not "error": workerd throws on it. A 3xx is refused below as non-OK.
        redirect: "manual",
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      throw new DnsLookupError("ECONNREFUSED", hostname);
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new DnsLookupError("ESERVFAIL", hostname);
    }

    const body = await readBoundedDohJson(response, hostname);

    if (!body || typeof body !== "object" || Array.isArray(body)) {
      throw new DnsLookupError("EBADRESP", hostname);
    }

    const status = typeof body.Status === "number" ? body.Status : -1;
    if (status !== 0) {
      const code = Object.hasOwn(RCODE_ERRORS, status)
        ? RCODE_ERRORS[status]
        : "EBADRESP";
      throw new DnsLookupError(code, hostname);
    }

    const answers = Array.isArray(body.Answer) ? (body.Answer as DohAnswer[]) : [];
    // Answers may include the CNAME chain; keep only TXT records.
    const records = answers
      .filter(
        (answer) =>
          Boolean(answer) &&
          typeof answer === "object" &&
          answer.type === TXT_TYPE &&
          typeof answer.data === "string",
      )
      .map((answer) => parseTxtData(answer.data as string));
    if (records.length === 0) {
      throw new DnsLookupError("ENODATA", hostname);
    }
    return records;
  };
}

export const resolveTxtOverHttps: TxtResolver = createDohTxtResolver();
