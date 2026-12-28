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

/** Hands over the body as it arrives, up to `maxBytes`, and returns its size. */
async function readBody(
  request: Request,
  maxBytes: number,
  take: (chunk: Uint8Array) => void,
): Promise<number> {
  const rawLength = request.headers.get("content-length")?.trim();
  if (rawLength && /^\d+$/.test(rawLength)) {
    const declared = Number(rawLength);
    if (!Number.isFinite(declared) || declared > maxBytes) {
      await request.body?.cancel().catch(() => undefined);
      throw new RequestJsonError("TOO_LARGE");
    }
  }

  if (!request.body) return 0;

  const reader = request.body.getReader();
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return totalBytes;
      if (!value) continue;
      if (value.byteLength > maxBytes - totalBytes) throw new RequestJsonError("TOO_LARGE");
      take(value);
      totalBytes += value.byteLength;
    }
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    if (error instanceof RequestJsonError) throw error;
    throw new RequestJsonError("INVALID_JSON");
  } finally {
    reader.releaseLock();
  }
}

export async function readBoundedBytes(
  request: Request,
  options: { maxBytes: number },
): Promise<Uint8Array<ArrayBuffer>> {
  const chunks: Uint8Array[] = [];
  const combined = new Uint8Array(await readBody(request, options.maxBytes, (chunk) => chunks.push(chunk)));
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return combined;
}

/**
 * Joins the pieces of a JSON text. One character beyond Latin-1, such as a curly
 * apostrophe, makes JavaScript keep all of it at two bytes each. With 10 MiB of
 * attachments that is more than a Worker has room for, so a few such characters
 * are written as JSON escapes, which mean the same.
 */
function joinJson(pieces: string[]): string {
  let characters = 0;
  let wide = 0;
  let escapable = true;
  let before = "";
  for (const piece of pieces) {
    characters += piece.length;
    wide += piece.match(/[\u0100-\uffff]/g)?.length ?? 0;
    // After a backslash it is a mistake, and must stay one.
    escapable &&= !/\\[\u0100-\uffff]/.test(before + piece.slice(0, 1)) && !/\\[\u0100-\uffff]/.test(piece);
    // A piece is empty when it was only part of a character.
    before = piece.slice(-1) || before;
  }
  // An escape takes six bytes, so a text full of such characters is better left alone.
  if (wide === 0 || wide > characters / 5 || !escapable) return pieces.join("");
  return pieces
    .map((piece) =>
      piece.replace(/[\u0100-\uffff]/g, (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`),
    )
    .join("");
}

export async function readBoundedJson(
  request: Request,
  options: { allowEmpty?: boolean; maxBytes: number },
): Promise<unknown> {
  const pieces: string[] = [];
  const decoder = new TextDecoder("utf-8", { fatal: true });
  await readBody(request, options.maxBytes, (chunk) => pieces.push(decoder.decode(chunk, { stream: true })));

  try {
    pieces.push(decoder.decode());
    const text = joinJson(pieces);
    pieces.length = 0;
    if (options.allowEmpty && text.trim().length === 0) return {};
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
