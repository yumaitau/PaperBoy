import {
  apiKeyUnauthorizedResponse,
  authenticateApiRequest,
} from "@/lib/api-key-request";
import {
  MAX_EMAIL_JSON_BYTES,
  readBoundedJson,
  RequestJsonError,
  requestJsonErrorResponse,
} from "@/lib/request-json";
import {
  mcpAuthInfo,
  paperBoyMcpHttpHandler,
} from "@/mcp/http";

function noStore(response: Response): Response {
  const headers = new Headers(response.headers);
  headers.set("Cache-Control", "no-store");
  headers.set("X-Content-Type-Options", "nosniff");

  return new Response(response.body, {
    headers,
    status: response.status,
    statusText: response.statusText,
  });
}

function rejectsOrigin(request: Request): boolean {
  const origin = request.headers.get("origin");

  if (!origin) {
    return false;
  }

  if (/[\u0000-\u001f\u007f]/.test(origin)) {
    return true;
  }

  try {
    const parsedOrigin = new URL(origin);
    if (parsedOrigin.origin !== origin) {
      return true;
    }
    return parsedOrigin.origin !== new URL(request.url).origin;
  } catch {
    return true;
  }
}

async function handleMcpRequest(request: Request) {
  if (rejectsOrigin(request)) {
    await request.body?.cancel().catch(() => undefined);
    return Response.json(
      {
        error: {
          code: "forbidden",
          message: "Cross-origin MCP requests are not allowed.",
        },
      },
      {
        headers: {
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
        },
        status: 403,
      },
    );
  }

  const rawLengthHeader = request.headers.get("content-length");
  if (rawLengthHeader !== null && /[\u0000-\u001f\u007f]/.test(rawLengthHeader)) {
    await request.body?.cancel().catch(() => undefined);
    return Response.json(
      {
        error: {
          code: "invalid_request",
          message: "Request headers are invalid.",
        },
      },
      {
        headers: {
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
        },
        status: 400,
      },
    );
  }
  const rawLength = rawLengthHeader?.trim();
  if (rawLength && /^\d+$/.test(rawLength)) {
    const declared = Number(rawLength);
    if (!Number.isFinite(declared) || declared > MAX_EMAIL_JSON_BYTES) {
      await request.body?.cancel().catch(() => undefined);
      return Response.json(
        {
          error: {
            code: "payload_too_large",
            message: "Request body exceeds the maximum allowed size.",
          },
        },
        {
          headers: {
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
          },
          status: 413,
        },
      );
    }
  }

  let principal: Awaited<ReturnType<typeof authenticateApiRequest>>;
  try {
    principal = await authenticateApiRequest(request);
  } catch {
    await request.body?.cancel().catch(() => undefined);
    return Response.json(
      {
        error: {
          code: "internal_error",
          message: "PaperBoy could not complete the MCP request.",
        },
      },
      {
        headers: {
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
        },
        status: 500,
      },
    );
  }

  if (!principal) {
    await request.body?.cancel().catch(() => undefined);
    return apiKeyUnauthorizedResponse();
  }

  // Read here, as the library stops at 4 MiB and an email may have 10 MiB of files.
  let parsedBody: unknown;
  const headers = new Headers(request.headers);
  headers.delete("content-length");
  headers.delete("transfer-encoding");
  let forwardedRequest = new Request(request.url, { headers, method: request.method });
  if (request.method === "POST") {
    try {
      parsedBody = await readBoundedJson(request, { maxBytes: MAX_EMAIL_JSON_BYTES });
    } catch (error) {
      if (!(error instanceof RequestJsonError) || error.code !== "INVALID_JSON") {
        return requestJsonErrorResponse(error);
      }
      // The library answers this in the form that agents know.
      forwardedRequest = new Request(request.url, { body: "{", headers, method: "POST" });
    }
  } else {
    await request.body?.cancel().catch(() => undefined);
  }

  try {
    const response = await paperBoyMcpHttpHandler.fetch(forwardedRequest, {
      parsedBody,
      authInfo: mcpAuthInfo(principal),
    });

    return noStore(response);
  } catch {
    return Response.json(
      {
        error: {
          code: "internal_error",
          message: "PaperBoy could not complete the MCP request.",
        },
      },
      {
        headers: {
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
        },
        status: 500,
      },
    );
  }
}

export const DELETE = handleMcpRequest;
export const GET = handleMcpRequest;
export const POST = handleMcpRequest;
