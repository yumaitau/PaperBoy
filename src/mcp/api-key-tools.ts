import { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import type { ApiKeyPrincipal } from "@/lib/api-key-auth";
import { AuthorizationError, ORG_PERMISSIONS } from "@/lib/authorization";
import { ApiKeyError, apiKeyIssue } from "@/lib/api-keys";
import { protocolTimestamp } from "@/lib/time";
import { PAPERBOY_MCP_SCHEMA_VERSION } from "@/mcp/contract";

export type McpApiKeyRecord = {
  createdAt: Date | null;
  display: string | null;
  environment: string;
  expiresAt: Date | null;
  id: string;
  keyId: string;
  lastUsedAt: Date | null;
  name: string;
  revokedAt: Date | null;
  scopes: string[] | null;
};

export type McpCreatedApiKeyRecord = {
  display: string;
  environment: string;
  expiresAt: Date | null;
  id: string;
  name: string;
  rawKey: string;
  scopes: string[] | null;
};

export const PAPERBOY_API_KEY_MCP_TOOL_NAMES = [
  "paperboy_list_api_keys",
  "paperboy_create_api_key",
  "paperboy_get_api_key",
  "paperboy_update_api_key",
  "paperboy_revoke_api_key",
] as const;

export const PAPERBOY_API_KEY_MCP_TOOL_DEFINITIONS = [
  {
    description:
      "List organization API keys. Secrets are never returned; only metadata and scopes.",
    mutating: false,
    name: PAPERBOY_API_KEY_MCP_TOOL_NAMES[0],
    schemaVersion: PAPERBOY_MCP_SCHEMA_VERSION,
  },
  {
    description:
      "Create one scoped organization API key. The raw secret is shown only in this response; store it immediately. Omit scopes to inherit the calling key's scopes (the creator role's full permissions for an unscoped key). The environment defaults to, and must match, the calling key's environment. Omit expiresAt for a key that never expires; otherwise give a future ISO 8601 time after which the key stops working.",
    mutating: true,
    name: PAPERBOY_API_KEY_MCP_TOOL_NAMES[1],
    schemaVersion: PAPERBOY_MCP_SCHEMA_VERSION,
  },
  {
    description:
      "Get one organization API key by ID. Secrets are never returned.",
    mutating: false,
    name: PAPERBOY_API_KEY_MCP_TOOL_NAMES[2],
    schemaVersion: PAPERBOY_MCP_SCHEMA_VERSION,
  },
  {
    description:
      "Rename one organization API key or replace its scopes. Scopes must stay within the editor role's permissions; null restores full role access.",
    mutating: true,
    name: PAPERBOY_API_KEY_MCP_TOOL_NAMES[3],
    schemaVersion: PAPERBOY_MCP_SCHEMA_VERSION,
  },
  {
    description:
      "Revoke one organization API key. Revoked keys stop working immediately. Emails that the key has queued or scheduled still go out, and are cancelled on the console's API keys page.",
    mutating: true,
    name: PAPERBOY_API_KEY_MCP_TOOL_NAMES[4],
    schemaVersion: PAPERBOY_MCP_SCHEMA_VERSION,
  },
] as const;

export type PaperBoyMcpApiKeyServices = {
  create: (
    principal: ApiKeyPrincipal,
    input: {
      environment?: unknown;
      expiresAt?: unknown;
      name: unknown;
      scopes?: unknown;
    },
  ) => Promise<McpCreatedApiKeyRecord>;
  get: (
    principal: ApiKeyPrincipal,
    apiKeyId: string,
  ) => Promise<McpApiKeyRecord>;
  list: (principal: ApiKeyPrincipal) => Promise<McpApiKeyRecord[]>;
  revoke: (
    principal: ApiKeyPrincipal,
    apiKeyId: string,
  ) => Promise<void>;
  update: (
    principal: ApiKeyPrincipal,
    apiKeyId: string,
    input: { name?: unknown; scopes?: unknown },
  ) => Promise<McpApiKeyRecord>;
};

const apiKeySchema = z.object({
  createdAt: z.iso.datetime({ offset: true }).nullable(),
  display: z.string().nullable(),
  environment: z.string(),
  expiresAt: z.iso.datetime({ offset: true }).nullable(),
  id: z.string().uuid(),
  keyId: z.string(),
  lastUsedAt: z.iso.datetime({ offset: true }).nullable(),
  name: z.string(),
  revokedAt: z.iso.datetime({ offset: true }).nullable(),
  scopes: z.array(z.string()).nullable(),
});

const createdApiKeySchema = z.object({
  display: z.string(),
  environment: z.string(),
  expiresAt: z.iso.datetime({ offset: true }).nullable(),
  id: z.string().uuid(),
  key: z.string(),
  name: z.string(),
  scopes: z.array(z.string()).nullable(),
});

const metadataSchema = {
  observedAt: z.iso.datetime({ offset: true }),
  protocolTimeZone: z.literal("UTC"),
  schemaVersion: z.literal(PAPERBOY_MCP_SCHEMA_VERSION),
};

const listOutputSchema = z.object({
  apiKeys: z.array(apiKeySchema),
  observedAt: metadataSchema.observedAt,
  protocolTimeZone: metadataSchema.protocolTimeZone,
  schemaVersion: metadataSchema.schemaVersion,
});

const apiKeyResponseOutputSchema = z.object({
  apiKey: apiKeySchema,
  observedAt: metadataSchema.observedAt,
  protocolTimeZone: metadataSchema.protocolTimeZone,
  schemaVersion: metadataSchema.schemaVersion,
});

const createdApiKeyOutputSchema = z.object({
  apiKey: createdApiKeySchema,
  observedAt: metadataSchema.observedAt,
  protocolTimeZone: metadataSchema.protocolTimeZone,
  schemaVersion: metadataSchema.schemaVersion,
});

const revokeOutputSchema = z.object({
  apiKeyId: z.string().uuid(),
  deleted: z.literal(true),
  observedAt: metadataSchema.observedAt,
  protocolTimeZone: metadataSchema.protocolTimeZone,
  schemaVersion: metadataSchema.schemaVersion,
});

const apiKeyIdInputSchema = z.object({ apiKeyId: z.string().uuid() }).strict();

const createApiKeyInputSchema = z
  .object({
    environment: z.enum(["live", "test"]).optional(),
    expiresAt: z.iso.datetime({ offset: true }).optional(),
    name: z.string().min(1).max(80),
    scopes: z.array(z.enum(ORG_PERMISSIONS)).max(100).nullable().optional(),
  })
  .strict();

const updateApiKeyInputSchema = z
  .object({
    apiKeyId: z.string().uuid(),
    name: z.string().min(1).max(80).optional(),
    scopes: z.array(z.enum(ORG_PERMISSIONS)).max(100).nullable().optional(),
  })
  .strict()
  .refine((value) => value.name !== undefined || value.scopes !== undefined, {
    message: "Provide a name or scopes to update.",
    path: ["body"],
  });

const revokeApiKeyInputSchema = z
  .object({ apiKeyId: z.string().uuid(), confirm: z.literal(true) })
  .strict();

function timestamp(value: Date | null): string | null {
  return value ? protocolTimestamp(value) : null;
}

function serialize(record: McpApiKeyRecord) {
  return {
    createdAt: timestamp(record.createdAt),
    display: record.display,
    environment: record.environment,
    expiresAt: timestamp(record.expiresAt),
    id: record.id,
    keyId: record.keyId,
    lastUsedAt: timestamp(record.lastUsedAt),
    name: record.name,
    revokedAt: timestamp(record.revokedAt),
    scopes: record.scopes,
  };
}

function unauthorizedResult() {
  return {
    content: [
      {
        text: "Authorization failed. Reconnect with a valid PaperBoy API key.",
        type: "text" as const,
      },
    ],
    isError: true,
  };
}

function errorResult(error: unknown) {
  let message = "The API key operation failed.";

  if (error instanceof AuthorizationError) {
    message =
      "The API key creator's current role does not allow this API key operation.";
  } else if (error instanceof ApiKeyError) {
    switch (error.code) {
      case "MEMBERSHIP_REQUIRED":
        message =
          "Create a new API key from a current organization owner or admin.";
        break;
      case "KEY_NOT_FOUND":
        message = "No API key with that ID exists in this organization.";
        break;
      case "INVALID_EXPIRY":
        message = "Choose an expiry in the future, or omit expiresAt.";
        break;
      case "KEY_NOT_REVOKED":
        message = "Revoke this API key before deleting it.";
        break;
      case "KEY_IN_USE":
        message =
          "Cancel broadcasts sent with this API key before deleting it.";
        break;
      default: {
        const issue = apiKeyIssue(error.code);
        message = issue ? `${issue.field}: ${issue.message}` : "Check the API key fields.";
      }
    }
  } else {
    console.error("PaperBoy MCP API key operation failed.");
  }

  return { content: [{ text: message, type: "text" as const }], isError: true };
}

function successResult(output: Record<string, unknown>) {
  return {
    content: [{ text: JSON.stringify(output, null, 2), type: "text" as const }],
    structuredContent: output,
  };
}

export function registerPaperBoyApiKeyTools(input: {
  authorize: () => Promise<ApiKeyPrincipal | null>;
  now?: () => Date;
  server: McpServer;
  services: PaperBoyMcpApiKeyServices;
}) {
  const now = input.now ?? (() => new Date());
  const metadata = () => ({
    observedAt: protocolTimestamp(now()),
    protocolTimeZone: "UTC" as const,
    schemaVersion: PAPERBOY_MCP_SCHEMA_VERSION,
  });

  input.server.registerTool(
    PAPERBOY_API_KEY_MCP_TOOL_NAMES[0],
    {
      annotations: {
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
        readOnlyHint: true,
      },
      description: PAPERBOY_API_KEY_MCP_TOOL_DEFINITIONS[0].description,
      inputSchema: z.object({}).strict(),
      outputSchema: listOutputSchema,
      title: "List PaperBoy API keys",
      _meta: { "paperboy/schemaVersion": PAPERBOY_MCP_SCHEMA_VERSION },
    },
    async () => {
      try {
        const principal = await input.authorize();
        if (!principal) return unauthorizedResult();
        const keys = await input.services.list(principal);
        return successResult({
          ...metadata(),
          apiKeys: keys.map(serialize),
        });
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  input.server.registerTool(
    PAPERBOY_API_KEY_MCP_TOOL_NAMES[1],
    {
      annotations: {
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
        readOnlyHint: false,
      },
      description: PAPERBOY_API_KEY_MCP_TOOL_DEFINITIONS[1].description,
      inputSchema: createApiKeyInputSchema,
      outputSchema: createdApiKeyOutputSchema,
      title: "Create a PaperBoy API key",
      _meta: { "paperboy/schemaVersion": PAPERBOY_MCP_SCHEMA_VERSION },
    },
    async ({ environment, expiresAt, name, scopes }) => {
      try {
        const principal = await input.authorize();
        if (!principal) return unauthorizedResult();
        const created = await input.services.create(principal, {
          environment,
          expiresAt,
          name,
          scopes,
        });
        return successResult({
          ...metadata(),
          apiKey: {
            display: created.display,
            environment: created.environment,
            expiresAt: timestamp(created.expiresAt),
            id: created.id,
            key: created.rawKey,
            name: created.name,
            scopes: created.scopes,
          },
        });
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  input.server.registerTool(
    PAPERBOY_API_KEY_MCP_TOOL_NAMES[2],
    {
      annotations: {
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
        readOnlyHint: true,
      },
      description: PAPERBOY_API_KEY_MCP_TOOL_DEFINITIONS[2].description,
      inputSchema: apiKeyIdInputSchema,
      outputSchema: apiKeyResponseOutputSchema,
      title: "Get a PaperBoy API key",
      _meta: { "paperboy/schemaVersion": PAPERBOY_MCP_SCHEMA_VERSION },
    },
    async ({ apiKeyId }) => {
      try {
        const principal = await input.authorize();
        if (!principal) return unauthorizedResult();
        const key = await input.services.get(principal, apiKeyId);
        return successResult({ ...metadata(), apiKey: serialize(key) });
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  input.server.registerTool(
    PAPERBOY_API_KEY_MCP_TOOL_NAMES[3],
    {
      annotations: {
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
        readOnlyHint: false,
      },
      description: PAPERBOY_API_KEY_MCP_TOOL_DEFINITIONS[3].description,
      inputSchema: updateApiKeyInputSchema,
      outputSchema: apiKeyResponseOutputSchema,
      title: "Update a PaperBoy API key",
      _meta: { "paperboy/schemaVersion": PAPERBOY_MCP_SCHEMA_VERSION },
    },
    async ({ apiKeyId, name, scopes }) => {
      try {
        const principal = await input.authorize();
        if (!principal) return unauthorizedResult();
        const key = await input.services.update(principal, apiKeyId, {
          name,
          scopes,
        });
        return successResult({ ...metadata(), apiKey: serialize(key) });
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  input.server.registerTool(
    PAPERBOY_API_KEY_MCP_TOOL_NAMES[4],
    {
      annotations: {
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
        readOnlyHint: false,
      },
      description: PAPERBOY_API_KEY_MCP_TOOL_DEFINITIONS[4].description,
      inputSchema: revokeApiKeyInputSchema,
      outputSchema: revokeOutputSchema,
      title: "Revoke a PaperBoy API key",
      _meta: { "paperboy/schemaVersion": PAPERBOY_MCP_SCHEMA_VERSION },
    },
    async ({ apiKeyId }) => {
      try {
        const principal = await input.authorize();
        if (!principal) return unauthorizedResult();
        await input.services.revoke(principal, apiKeyId);
        return successResult({
          ...metadata(),
          apiKeyId,
          deleted: true as const,
        });
      } catch (error) {
        return errorResult(error);
      }
    },
  );
}
