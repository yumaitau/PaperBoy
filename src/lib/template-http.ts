import type { ApiKeyPrincipal } from "@/lib/api-key-auth";
import { AuthorizationError, requireKeyScope } from "@/lib/authorization";
import {
  MAX_TEMPLATE_JSON_BYTES,
  MAX_WORKFLOW_JSON_BYTES,
  readBoundedJson,
  requestJsonErrorResponse,
} from "@/lib/request-json";
import {
  TemplateError,
  type TemplatePreview,
  type TemplateRecord,
} from "@/lib/template-core";

export type TemplateHttpServices = {
  create: (
    principal: ApiKeyPrincipal,
    payload: unknown,
  ) => Promise<TemplateRecord>;
  delete: (
    principal: ApiKeyPrincipal,
    templateId: string,
  ) => Promise<void>;
  duplicate: (
    principal: ApiKeyPrincipal,
    templateId: string,
  ) => Promise<TemplateRecord>;
  publish: (
    principal: ApiKeyPrincipal,
    templateId: string,
  ) => Promise<TemplateRecord>;
  get: (
    principal: ApiKeyPrincipal,
    templateId: string,
  ) => Promise<TemplateRecord>;
  list: (principal: ApiKeyPrincipal) => Promise<TemplateRecord[]>;
  preview: (
    principal: ApiKeyPrincipal,
    templateId: string,
    data: unknown,
  ) => Promise<TemplatePreview>;
  update: (
    principal: ApiKeyPrincipal,
    templateId: string,
    payload: unknown,
  ) => Promise<TemplateRecord>;
};

export type TemplateHttpDependencies = {
  authenticate: (request: Request) => Promise<ApiKeyPrincipal | null>;
  services: TemplateHttpServices;
};

function json(data: unknown, status: number, headers?: HeadersInit): Response {
  return Response.json(data, {
    headers: {
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      ...headers,
    },
    status,
  });
}

function unauthorized(): Response {
  return json(
    {
      error: {
        code: "unauthorized",
        message: "A valid PaperBoy API key is required.",
      },
    },
    401,
    { "WWW-Authenticate": 'Bearer realm="PaperBoy"' },
  );
}

function failure(error: unknown): Response {
  if (error instanceof AuthorizationError) {
    return json(
      {
        error: {
          code: "forbidden",
          message:
            "The API key creator's current role does not allow this template operation.",
        },
      },
      403,
    );
  }

  if (error instanceof TemplateError) {
    if (error.code === "MEMBERSHIP_REQUIRED") {
      return json(
        {
          error: {
            code: "membership_required",
            message:
              "Create a new API key from a current organization owner or admin.",
          },
        },
        403,
      );
    }

    if (error.code === "TEMPLATE_NOT_FOUND") {
      return json(
        {
          error: {
            code: "template_not_found",
            message: "No template with that ID exists in this organization.",
          },
        },
        404,
      );
    }

    if (error.code === "TEMPLATE_EXISTS") {
      return json(
        {
          error: {
            code: "template_exists",
            message:
              "A template with that name already exists in this organization.",
          },
        },
        409,
      );
    }

    return json(
      {
        error: {
          code: "validation_error",
          fields: error.issues,
          message: "Correct the invalid template fields and try again.",
        },
      },
      422,
    );
  }

  console.error("PaperBoy template API operation failed.");
  return json(
    {
      error: {
        code: "internal_error",
        message: "The template operation failed.",
      },
    },
    500,
  );
}

function serialize(template: TemplateRecord) {
  const timestamp = (value: Date | null) => value?.toISOString() ?? null;
  return {
    created_at: template.createdAt.toISOString(),
    html: template.html,
    id: template.id,
    name: template.name,
    published_at: timestamp(template.publishedAt),
    published_version: template.publishedVersion,
    react: template.react,
    required_variables: template.requiredVariables,
    status: template.status,
    subject: template.subject,
    text: template.text,
    updated_at: template.updatedAt.toISOString(),
    version: template.version,
  };
}

function previewData(payload: unknown): unknown {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new TemplateError("VALIDATION_ERROR", [
      { field: "body", message: "Must be a JSON object." },
    ]);
  }
  const prototype = Object.getPrototypeOf(payload);
  if (prototype !== Object.prototype && prototype !== null) {
    throw new TemplateError("VALIDATION_ERROR", [
      { field: "body", message: "Must be a JSON object." },
    ]);
  }

  const input = payload as Record<string, unknown>;
  const unsupported = Object.keys(input).filter((field) => field !== "data");

  if (unsupported.length > 0) {
    throw new TemplateError(
      "VALIDATION_ERROR",
      unsupported.slice(0, 100).map((field) => ({
        field,
        message: "This field is not supported.",
      })),
    );
  }

  return Object.hasOwn(input, "data") ? input.data : {};
}

async function requestBody(
  request: Request,
  maxBytes = MAX_TEMPLATE_JSON_BYTES,
): Promise<unknown> {
  return readBoundedJson(request, { maxBytes });
}

function invalidJson(error?: unknown): Response {
  return requestJsonErrorResponse(error);
}

export async function handleListTemplatesRequest(
  request: Request,
  dependencies: TemplateHttpDependencies,
): Promise<Response> {
  const principal = await dependencies.authenticate(request);

  if (!principal) {
    return unauthorized();
  }

  try {
    requireKeyScope(principal.scopes, "templates.read");
    const templates = await dependencies.services.list(principal);
    return json({ data: templates.map(serialize) }, 200);
  } catch (error) {
    return failure(error);
  }
}

export async function handleCreateTemplateRequest(
  request: Request,
  dependencies: TemplateHttpDependencies,
): Promise<Response> {
  const principal = await dependencies.authenticate(request);

  if (!principal) {
    await request.body?.cancel().catch(() => undefined);
    return unauthorized();
  }

  try {
    requireKeyScope(principal.scopes, "templates.create");
  } catch (error) {
    await request.body?.cancel().catch(() => undefined);
    return failure(error);
  }

  let payload: unknown;

  try {
    payload = await requestBody(request);
  } catch (error) {
    return invalidJson(error);
  }

  try {
    const template = await dependencies.services.create(principal, payload);
    return json(serialize(template), 201);
  } catch (error) {
    return failure(error);
  }
}

export async function handleGetTemplateRequest(
  request: Request,
  templateId: string,
  dependencies: TemplateHttpDependencies,
): Promise<Response> {
  const principal = await dependencies.authenticate(request);

  if (!principal) {
    return unauthorized();
  }

  try {
    requireKeyScope(principal.scopes, "templates.read");
    const template = await dependencies.services.get(principal, templateId);
    return json(serialize(template), 200);
  } catch (error) {
    return failure(error);
  }
}

export async function handleUpdateTemplateRequest(
  request: Request,
  templateId: string,
  dependencies: TemplateHttpDependencies,
): Promise<Response> {
  const principal = await dependencies.authenticate(request);

  if (!principal) {
    await request.body?.cancel().catch(() => undefined);
    return unauthorized();
  }

  try {
    requireKeyScope(principal.scopes, "templates.update");
  } catch (error) {
    await request.body?.cancel().catch(() => undefined);
    return failure(error);
  }

  let payload: unknown;

  try {
    payload = await requestBody(request);
  } catch (error) {
    return invalidJson(error);
  }

  try {
    const template = await dependencies.services.update(
      principal,
      templateId,
      payload,
    );
    return json(serialize(template), 200);
  } catch (error) {
    return failure(error);
  }
}

export async function handleDeleteTemplateRequest(
  request: Request,
  templateId: string,
  dependencies: TemplateHttpDependencies,
): Promise<Response> {
  const principal = await dependencies.authenticate(request);

  if (!principal) {
    return unauthorized();
  }

  try {
    requireKeyScope(principal.scopes, "templates.delete");
    await dependencies.services.delete(principal, templateId);
    return json({ deleted: true, id: templateId }, 200);
  } catch (error) {
    return failure(error);
  }
}

export async function handlePreviewTemplateRequest(
  request: Request,
  templateId: string,
  dependencies: TemplateHttpDependencies,
): Promise<Response> {
  const principal = await dependencies.authenticate(request);

  if (!principal) {
    await request.body?.cancel().catch(() => undefined);
    return unauthorized();
  }

  try {
    requireKeyScope(principal.scopes, "templates.read");
  } catch (error) {
    await request.body?.cancel().catch(() => undefined);
    return failure(error);
  }

  let payload: unknown;

  try {
    payload = await requestBody(request, MAX_WORKFLOW_JSON_BYTES);
  } catch (error) {
    return invalidJson(error);
  }

  try {
    const preview = await dependencies.services.preview(
      principal,
      templateId,
      previewData(payload),
    );
    return json(
      {
        html: preview.html,
        missing_variables: preview.missingVariables,
        subject: preview.subject,
        template_id: templateId,
        text: preview.text,
      },
      200,
    );
  } catch (error) {
    return failure(error);
  }
}

export async function handlePublishTemplateRequest(
  request: Request,
  templateId: string,
  dependencies: TemplateHttpDependencies,
): Promise<Response> {
  const principal = await dependencies.authenticate(request);

  if (!principal) {
    return unauthorized();
  }

  try {
    requireKeyScope(principal.scopes, "templates.update");
    const template = await dependencies.services.publish(
      principal,
      templateId,
    );
    return json(serialize(template), 200);
  } catch (error) {
    return failure(error);
  }
}

export async function handleDuplicateTemplateRequest(
  request: Request,
  templateId: string,
  dependencies: TemplateHttpDependencies,
): Promise<Response> {
  const principal = await dependencies.authenticate(request);

  if (!principal) {
    return unauthorized();
  }

  try {
    requireKeyScope(principal.scopes, "templates.create");
    return json(
      serialize(await dependencies.services.duplicate(principal, templateId)),
      201,
    );
  } catch (error) {
    return failure(error);
  }
}
