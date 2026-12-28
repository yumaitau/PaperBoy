import { expect, test } from "bun:test";
import { checkDomainDnsRecord } from "../src/lib/domain-core";
import {
  createDohTxtResolver,
  DnsLookupError,
  parseTxtData,
} from "../src/lib/dns-over-https";

function fakeFetch(body: unknown, init: { status?: number } = {}) {
  const calls: { url: string; accept: string | null }[] = [];
  const impl = (async (input: string | URL | Request, options?: RequestInit) => {
    calls.push({
      accept: new Headers(options?.headers).get("accept"),
      url: String(input),
    });
    return new Response(JSON.stringify(body), {
      headers: { "content-type": "application/dns-json" },
      status: init.status ?? 200,
    });
  }) as typeof fetch;
  return { calls, impl };
}

test("DoH resolver queries Cloudflare's JSON API and returns TXT character-strings", async () => {
  const fake = fakeFetch({
    Answer: [
      { data: "alias.example.com.", name: "example.com", type: 5 },
      { data: '"v=spf1 " "mx ~all"', name: "example.com", type: 16 },
      { data: '"paperboy-verification=abc"', name: "example.com", type: 16 },
    ],
    Status: 0,
  });
  const resolve = createDohTxtResolver({ fetch: fake.impl });
  const records = await resolve("example.com");

  expect(records).toEqual([["v=spf1 ", "mx ~all"], ["paperboy-verification=abc"]]);
  expect(fake.calls).toHaveLength(1);
  const url = new URL(fake.calls[0].url);
  expect(url.origin + url.pathname).toBe("https://cloudflare-dns.com/dns-query");
  expect(url.searchParams.get("name")).toBe("example.com");
  expect(url.searchParams.get("type")).toBe("TXT");
  expect(fake.calls[0].accept).toBe("application/dns-json");
});

test("DoH errors map to node:dns codes so record checks classify them unchanged", async () => {
  const record = {
    description: "",
    key: "ownership" as const,
    name: "_paperboy.example.com",
    required: true,
    status: "unchecked" as const,
    type: "TXT" as const,
    value: "paperboy-verification=abc",
  };
  const cases: [unknown, number | undefined, string, string][] = [
    [{ Status: 3 }, undefined, "ENOTFOUND", "missing"],
    [{ Answer: [], Status: 0 }, undefined, "ENODATA", "missing"],
    [{ Status: 2 }, undefined, "ESERVFAIL", "error"],
    [{ Status: 5 }, undefined, "EREFUSED", "error"],
    [{}, 502, "ESERVFAIL", "error"],
  ];
  for (const [body, status, code, checkStatus] of cases) {
    const resolve = createDohTxtResolver({ fetch: fakeFetch(body, { status }).impl });
    const error = await resolve("example.com").catch((caught) => caught);
    expect(error).toBeInstanceOf(DnsLookupError);
    expect(error.code).toBe(code);
    expect(await checkDomainDnsRecord(record as never, resolve)).toBe(checkStatus as never);
  }

  const offline = createDohTxtResolver({
    fetch: (async () => {
      throw new TypeError("network down");
    }) as unknown as typeof fetch,
  });
  expect(await checkDomainDnsRecord(record as never, offline)).toBe("error");

  const matched = createDohTxtResolver({
    fetch: fakeFetch({ Answer: [{ data: '"paperboy-verification=abc"', type: 16 }], Status: 0 }).impl,
  });
  expect(await checkDomainDnsRecord(record as never, matched)).toBe("matched");

  for (const malformed of [null, "oops", 42, []]) {
    const bad = createDohTxtResolver({ fetch: fakeFetch(malformed).impl });
    const error = await bad("example.com").catch((caught) => caught);
    expect(error).toBeInstanceOf(DnsLookupError);
    expect(error.code).toBe("EBADRESP");
    expect(await checkDomainDnsRecord(record as never, bad)).toBe("error");
  }

  const sparse = createDohTxtResolver({
    fetch: fakeFetch({
      Answer: [null, "junk", { data: '"paperboy-verification=abc"', type: 16 }],
      Status: 0,
    }).impl,
  });
  expect(await sparse("example.com")).toEqual([["paperboy-verification=abc"]]);
});

test("TXT presentation strings are unescaped and long DKIM records are rejoined by callers", () => {
  expect(parseTxtData('"a\\"b" "c\\\\d" "\\065\\066"')).toEqual(['a"b', "c\\d", "AB"]);
  expect(parseTxtData("unquoted value")).toEqual(["unquoted value"]);
  const dkim = `v=DKIM1; k=rsa; p=${"A".repeat(300)}`;
  const chunks = parseTxtData(`"${dkim.slice(0, 255)}" "${dkim.slice(255)}"`);
  expect(chunks.join("")).toBe(dkim);
  // Supplementary Unicode characters (surrogate pairs) must not be corrupted.
  expect(parseTxtData('"hello 🚀" "\\🚀"')).toEqual(["hello 🚀", "🚀"]);
  // Out-of-range decimal escapes (>255) must not wrap modulo 256, and tabs separate chunks.
  expect(parseTxtData('"\\999"\t"ok"')).toEqual(["999", "ok"]);
});

test("DoH resolver rejects oversized response streams with EBADRESP without buffering unbounded payloads", async () => {
  let chunksRead = 0;
  let cancelled = false;
  const resolve = createDohTxtResolver({
    fetch: (async () => {
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          chunksRead += 1;
          controller.enqueue(new Uint8Array(64 * 1024).fill(0x20));
        },
        cancel() {
          cancelled = true;
        },
      });
      return new Response(stream, {
        headers: { "content-type": "application/dns-json" },
        status: 200,
      });
    }) as unknown as typeof fetch,
  });

  const error = await resolve("example.com").catch((caught) => caught);
  expect(error).toBeInstanceOf(DnsLookupError);
  expect(error.code).toBe("EBADRESP");
  expect(cancelled).toBe(true);
  expect(chunksRead).toBeLessThanOrEqual(8);
});

test("DoH resolver refuses redirects and rejects invalid UTF-8 response payloads", async () => {
  let seenRedirect: RequestRedirect | undefined;
  const resolveInvalidUtf8 = createDohTxtResolver({
    fetch: (async (_input: string | URL | Request, options?: RequestInit) => {
      seenRedirect = options?.redirect;
      return new Response(new Uint8Array([0x7b, 0xff, 0xfe, 0x7d]), {
        headers: { "content-type": "application/dns-json" },
        status: 200,
      });
    }) as unknown as typeof fetch,
  });

  const error = await resolveInvalidUtf8("example.com").catch((caught) => caught);
  expect(seenRedirect).toBe("manual");
  const redirected = await createDohTxtResolver({
    fetch: (async () =>
      new Response(null, {
        headers: { location: "https://attacker.example" },
        status: 302,
      })) as unknown as typeof fetch,
  })("example.com").catch((caught) => caught);
  expect(redirected).toBeInstanceOf(DnsLookupError);
  expect(redirected.code).toBe("ESERVFAIL");
  expect(error).toBeInstanceOf(DnsLookupError);
  expect(error.code).toBe("EBADRESP");

  const resolveOversizedBodyless = createDohTxtResolver({
    fetch: (async () => ({
      body: null,
      headers: new Headers(),
      ok: true,
      status: 200,
      text: async () => `{"Status":0,"Answer":[{"type":16,"data":"${"x".repeat(300 * 1024)}"}]}`,
    })) as unknown as typeof fetch,
  });
  const bodylessError = await resolveOversizedBodyless("example.com").catch(
    (caught) => caught,
  );
  expect(bodylessError).toBeInstanceOf(DnsLookupError);
  expect(bodylessError.code).toBe("EBADRESP");

  let overflowCancelled = false;
  const resolveHugeLength = createDohTxtResolver({
    fetch: (async () => {
      const stream = new ReadableStream({
        pull(controller) {
          controller.enqueue(new Uint8Array([123, 125]));
        },
        cancel() {
          overflowCancelled = true;
        },
      });
      return new Response(stream, {
        headers: {
          "content-length": "9".repeat(400),
          "content-type": "application/dns-json",
        },
        status: 200,
      });
    }) as unknown as typeof fetch,
  });
  const hugeErr = await resolveHugeLength("example.com").catch((caught) => caught);
  expect(hugeErr).toBeInstanceOf(DnsLookupError);
  expect(hugeErr.code).toBe("EBADRESP");
  expect(overflowCancelled).toBe(true);
});

test("DoH resolver validates endpoint, timeoutMs, and hostname before issuing network requests", async () => {
  for (const badEndpoint of [
    "",
    "file:///etc/hosts",
    "https://user:secret@cloudflare-dns.com/dns-query",
    "https://cloudflare-dns.com/dns-query?extra=1",
    "https://cloudflare-dns.com/dns-query#frag",
    " https://cloudflare-dns.com/dns-query",
    "https://cloudflare-dns.com/dns-query\r\n",
  ]) {
    expect(() => createDohTxtResolver({ endpoint: badEndpoint })).toThrow(TypeError);
  }
  for (const badTimeout of [0, -1, 1.5, Number.NaN, 300_001]) {
    expect(() => createDohTxtResolver({ timeoutMs: badTimeout })).toThrow(TypeError);
  }

  let fetchCalls = 0;
  const resolve = createDohTxtResolver({
    fetch: (async () => {
      fetchCalls += 1;
      return new Response("{}");
    }) as unknown as typeof fetch,
  });
  for (const badHost of ["", "bad host.example", "bad\r\nhost.example", "a".repeat(254)]) {
    const err = await resolve(badHost).catch((caught) => caught);
    expect(err).toBeInstanceOf(DnsLookupError);
    expect(err.code).toBe("ENOTFOUND");
  }
  expect(fetchCalls).toBe(0);
});
