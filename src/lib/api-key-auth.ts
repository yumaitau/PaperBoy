import { and, eq, gt, isNull, or } from "drizzle-orm";
import { db } from "@/db";
import { apiKeys } from "@/db/schema";
import {
  isApiKeyEnvironment,
  parseApiKey,
  verifyApiKeyHash,
  type ApiKeyEnvironment,
} from "@/lib/api-key-crypto";
import {
  ORG_PERMISSIONS,
  type OrgPermission,
} from "@/lib/authorization";

export type ApiKeyPrincipal = {
  actorUserId: string | null;
  apiKeyId: string;
  environment: ApiKeyEnvironment;
  orgId: string;
  scopes: OrgPermission[] | null;
};

/**
 * "Last used" is recorded at most once a minute per key. It is an audit hint,
 * and writing it on every request would add a D1 round trip and a billed row
 * write to every API call.
 */
const LAST_USED_RESOLUTION_MS = 60_000;

export async function authenticateApiKey(
  rawKey: unknown,
): Promise<ApiKeyPrincipal | null> {
  const parsed = parseApiKey(rawKey);

  if (!parsed || typeof rawKey !== "string") {
    return null;
  }

  const [candidate] = await db
    .select({
      actorUserId: apiKeys.createdByUserId,
      deletedAt: apiKeys.deletedAt,
      environment: apiKeys.environment,
      id: apiKeys.id,
      expiresAt: apiKeys.expiresAt,
      keyHash: apiKeys.keyHash,
      lastUsedAt: apiKeys.lastUsedAt,
      orgId: apiKeys.orgId,
      revokedAt: apiKeys.revokedAt,
      scopes: apiKeys.scopes,
    })
    .from(apiKeys)
    .where(eq(apiKeys.keyId, parsed.keyId))
    .limit(1);

  const now = new Date();
  if (
    !candidate ||
    candidate.deletedAt ||
    candidate.revokedAt ||
    (candidate.expiresAt && candidate.expiresAt.getTime() <= now.getTime()) ||
    candidate.environment !== parsed.environment ||
    !isApiKeyEnvironment(candidate.environment) ||
    !verifyApiKeyHash(rawKey, candidate.keyHash)
  ) {
    return null;
  }

  const lastUsedAt = candidate.lastUsedAt?.getTime() ?? 0;
  // Either direction, so a timestamp from a fast clock cannot freeze the value.
  if (Math.abs(now.getTime() - lastUsedAt) >= LAST_USED_RESOLUTION_MS) {
    const [authenticated] = await db
      .update(apiKeys)
      .set({ lastUsedAt: now })
      .where(
        and(
          eq(apiKeys.id, candidate.id),
          eq(apiKeys.keyHash, candidate.keyHash),
          isNull(apiKeys.deletedAt),
          isNull(apiKeys.revokedAt),
          or(isNull(apiKeys.expiresAt), gt(apiKeys.expiresAt, now)),
        ),
      )
      .returning({ id: apiKeys.id });

    if (!authenticated) {
      return null;
    }
  }

  return {
    actorUserId: candidate.actorUserId,
    apiKeyId: candidate.id,
    environment: candidate.environment,
    orgId: candidate.orgId,
    scopes: normalizeScopes(candidate.scopes),
  };
}

const KNOWN_PERMISSIONS = new Set<string>(ORG_PERMISSIONS);

function normalizeScopes(value: unknown): OrgPermission[] | null {
  if (value === null || value === undefined) {
    return null;
  }

  // Fail closed: a malformed or unknown stored scope must never widen a key to
  // unrestricted (null) access. Unknown entries are dropped.
  if (!Array.isArray(value)) {
    return [];
  }

  return value.filter(
    (entry): entry is OrgPermission =>
      typeof entry === "string" && KNOWN_PERMISSIONS.has(entry),
  );
}
