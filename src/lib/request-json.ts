export const MAX_CONTROL_JSON_BYTES = 256 * 1024;
export const MAX_WORKFLOW_JSON_BYTES = 1 * 1024 * 1024;
export const MAX_IMPORT_JSON_BYTES = 2 * 1024 * 1024;
export const MAX_BROADCAST_JSON_BYTES = 8 * 1024 * 1024;
export const MAX_TEMPLATE_JSON_BYTES = 16 * 1024 * 1024;
export const MAX_EMAIL_JSON_BYTES = 20 * 1024 * 1024;
export const MAX_EMAIL_BATCH_JSON_BYTES = 32 * 1024 * 1024;

export type RequestJsonErrorCode = "INVALID_JSON" | "TOO_LARGE";

export class RequestJsonError extends Error {
  constructor(readonly code: RequestJsonErrorCode) {
    super(code);
    this.name = "RequestJsonError";
  }
}

export async function readBoundedBytes(
  request: Request,
  options: { maxBytes: number },
): Promise<Uint8Array<ArrayBuffer>> {
  const rawLength = request.headers.get("content-length")?.trim();
  if (rawLength && /^\d+$/.test(rawLength)) {
    const declared = Number(rawLength);
    if (!Number.isFinite(declared) || declared > options.maxBytes) {
      await request.body?.cancel().catch(() => undefined);
      throw new RequestJsonError("TOO_LARGE");
    }
  }

  if (!request.body) {
    return new Uint8Array(0);
  }

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      if (value.byteLength > options.maxBytes - totalBytes) {
        await reader.cancel().catch(() => undefined);
        throw new RequestJsonError("TOO_LARGE");
      }
      chunks.push(value);
      totalBytes += value.byteLength;
    }
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    if (error instanceof RequestJsonError) throw error;
    throw new RequestJsonError("INVALID_JSON");
  } finally {
    reader.releaseLock();
  }

  const combined = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return combined;
}

export async function readBoundedJson(
  request: Request,
  options: { allowEmpty?: boolean; maxBytes: number },
): Promise<unknown> {
  if (!request.body) {
    const rawLength = request.headers.get("content-length")?.trim();
    if (rawLength && /^\d+$/.test(rawLength)) {
      const declared = Number(rawLength);
      if (!Number.isFinite(declared) || declared > options.maxBytes) {
        throw new RequestJsonError("TOO_LARGE");
      }
    }
    if (options.allowEmpty) return {};
    throw new RequestJsonError("INVALID_JSON");
  }

  const combined = await readBoundedBytes(request, options);

  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(combined);
  } catch {
    throw new RequestJsonError("INVALID_JSON");
  }

  if (options.allowEmpty && text.trim().length === 0) {
    return {};
  }

  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new RequestJsonError("INVALID_JSON");
  }
}

export function requestJsonErrorResponse(
  error: unknown,
  options: { headers?: HeadersInit; invalidMessage?: string } = {},
): Response {
  const headers = {
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    ...options.headers,
  };
  if (error instanceof RequestJsonError && error.code === "TOO_LARGE") {
    return Response.json(
      {
        error: {
          code: "payload_too_large",
          message: "Request body exceeds the maximum allowed size.",
        },
      },
      { headers, status: 413 },
    );
  }
  return Response.json(
    {
      error: {
        code: "invalid_json",
        message: options.invalidMessage ?? "Provide a valid JSON request body.",
      },
    },
    { headers, status: 400 },
  );
}

export async function readBoundedJsonOrResponse(
  request: Request,
  options: {
    allowEmpty?: boolean;
    headers?: HeadersInit;
    invalidMessage?: string;
    maxBytes: number;
  },
): Promise<{ ok: true; value: unknown } | { ok: false; response: Response }> {
  try {
    return { ok: true, value: await readBoundedJson(request, options) };
  } catch (error) {
    return {
      ok: false,
      response: requestJsonErrorResponse(error, options),
    };
  }
}
