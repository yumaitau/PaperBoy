import { normalizeSendingDomain } from "@/lib/domain-core";
import type {
  LiveOutboundProvider,
  OutboundProviderConnectionDetails,
} from "@/lib/outbound-provider-core";
import { providerManagesSenderIdentity } from "@/lib/outbound-provider-configuration";
import { testConfiguredOutboundProvider } from "@/lib/outbound-provider-runtime";

const CACHE_TTL_MS = 60_000;
const MAX_CACHE_ENTRIES = 500;

type ConnectionTest = (input: {
  environment?: Readonly<Record<string, string | undefined>>;
  orgId: string;
  provider: LiveOutboundProvider;
}) => Promise<OutboundProviderConnectionDetails | null>;

/**
 * Results only, never the lookup in progress. On Workers a promise belongs to
 * the request that started it: if that request is cancelled it never settles,
 * and every other request sharing it would hang.
 */
type CachedIdentities = {
  expiresAt: number;
  value: string[];
};

const cache = new Map<string, CachedIdentities>();

function pruneCache(now: number): void {
  for (const [entryKey, entry] of cache) {
    if (entry.expiresAt <= now) {
      cache.delete(entryKey);
    }
  }
  while (cache.size >= MAX_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

function normalizedVerifiedDomains(
  details: OutboundProviderConnectionDetails | null,
): string[] {
  if (!details?.sendingEnabled) return [];

  return [
    ...new Set(
      details.verifiedDomains
        .map(normalizeSendingDomain)
        .filter((domain): domain is string => Boolean(domain)),
    ),
  ].sort();
}

export async function providerVerifiedSenderDomains(input: {
  environment?: Readonly<Record<string, string | undefined>>;
  now?: () => number;
  orgId: string;
  provider: LiveOutboundProvider;
  testConnection?: ConnectionTest;
}): Promise<string[]> {
  const testConnection = input.testConnection ?? testConfiguredOutboundProvider;

  if (
    input.testConnection ||
    (input.environment !== undefined && input.environment !== process.env)
  ) {
    return normalizedVerifiedDomains(await testConnection(input));
  }

  const now = input.now?.() ?? Date.now();
  const key = `${input.orgId}:${input.provider}`;
  const cached = cache.get(key);
  if (cached && cached.expiresAt > now) return cached.value;

  const value = normalizedVerifiedDomains(await testConnection(input));
  pruneCache(now);
  cache.set(key, { expiresAt: now + CACHE_TTL_MS, value });
  return value;
}

export async function readySenderDomains(input: {
  defaultProvider: LiveOutboundProvider;
  domains: Array<{
    dkimKeys: Array<{ status: string }>;
    id: string;
    name: string;
    status: string;
  }>;
  environment?: Readonly<Record<string, string | undefined>>;
  orgId: string;
  providerDomains: Array<{
    effectiveProvider: LiveOutboundProvider;
    id: string;
  }>;
  testConnection?: ConnectionTest;
}): Promise<string[]> {
  const effectiveProviders = new Map(
    input.providerDomains.map((domain) => [
      domain.id,
      domain.effectiveProvider,
    ]),
  );
  // Providers that own sender identity (Amazon SES identities; Cloudflare
  // Email Sending onboarded domains) decide which domains are ready for them.
  const managed = (provider: LiveOutboundProvider) =>
    providerManagesSenderIdentity({ provider });
  const managedProviders = [
    ...new Set(
      [
        input.defaultProvider,
        ...input.providerDomains.map((domain) => domain.effectiveProvider),
      ].filter(managed),
    ),
  ];
  const providerReady = new Map<LiveOutboundProvider, Set<string>>(
    await Promise.all(
      managedProviders.map(
        async (provider): Promise<[LiveOutboundProvider, Set<string>]> => {
          try {
            return [
              provider,
              new Set(
                await providerVerifiedSenderDomains({
                  environment: input.environment,
                  orgId: input.orgId,
                  provider,
                  testConnection: input.testConnection,
                }),
              ),
            ];
          } catch {
            return [provider, new Set<string>()];
          }
        },
      ),
    ),
  );
  const localDomains = input.domains
    .filter((domain) => {
      const provider = effectiveProviders.get(domain.id);
      return (
        domain.status === "verified" &&
        domain.dkimKeys.some((key) => key.status === "active") &&
        (!provider ||
          !managed(provider) ||
          Boolean(providerReady.get(provider)?.has(domain.name)))
      );
    })
    .map((domain) => domain.name);

  // What the default provider has verified is no use to a domain that goes through
  // another. What that other one has verified is, also without records of ours.
  const elsewhere = new Map(
    input.domains.flatMap(({ id, name }) => {
      const provider = effectiveProviders.get(id) ?? input.defaultProvider;
      return provider === input.defaultProvider ? [] : [[name, provider] as const];
    }),
  );
  return [
    ...new Set([
      ...localDomains,
      ...[...elsewhere].flatMap(([name, provider]) => (providerReady.get(provider)?.has(name) ? [name] : [])),
      ...(managed(input.defaultProvider)
        ? [...(providerReady.get(input.defaultProvider) ?? [])].filter((name) => !elsewhere.has(name))
        : []),
    ]),
  ].sort();
}
