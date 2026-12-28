import {
  OutboundProviderConfigurationError,
  providerAwsSesConfiguration,
  providerCloudflareEmailBinding,
  providerConfigurationErrorMessage,
  providerSmtpConfiguration,
  requireProviderConfigured,
  type ProviderRuntime,
  cloudflareEmailSenderDomains,
} from "@/lib/outbound-provider-configuration";
import { createCloudflareEmailAdapter } from "@/lib/cloudflare-email-adapter";
import {
  type OutboundProviderConnectionDetails,
  type LiveOutboundProvider,
  type OutboundProviderAdapter,
} from "@/lib/outbound-provider-core";
import { createAwsSesAdapter, type AwsSesQuotaCache } from "@/lib/aws-ses-adapter";
import type { AwsSesQuotaGuard } from "@/lib/aws-ses-quota";
import { createSmtpAdapter } from "@/lib/smtp-adapter";
import {
  OutboundDeliveryError,
  testSinkAdapter,
  type OutboundAdapter,
} from "@/lib/worker-core";

/**
 * Every email gets an adapter of its own, and Amazon answers a question about the
 * quota about once a second, so asking for each email would hold up a busy sender.
 */
const awsSesQuotas: AwsSesQuotaCache = new Map();

export function createConfiguredOutboundProvider(input: {
  awsSesQuotaGuard?: AwsSesQuotaGuard;
  environment?: Readonly<Record<string, string | undefined>>;
  orgId: string;
  provider: LiveOutboundProvider;
  runtime?: ProviderRuntime;
}): OutboundProviderAdapter {
  requireProviderConfigured(input);

  if (input.provider === "cloudflare-email") {
    const binding = providerCloudflareEmailBinding(input);
    if (binding) {
      return createCloudflareEmailAdapter({
        binding,
        senderDomains: cloudflareEmailSenderDomains(input.environment),
      });
    }
  }

  if (input.provider === "smtp" || input.provider === "cloudflare-email") {
    const configuration = providerSmtpConfiguration({
      environment: input.environment,
      orgId: input.orgId,
      provider: input.provider,
    });
    if (!configuration) {
      throw new OutboundProviderConfigurationError(
        "CREDENTIALS_MISSING",
        input.provider,
      );
    }
    return createSmtpAdapter({
      environment: configuration.environment,
      provider: input.provider,
    });
  }

  if (input.provider === "aws-ses") {
    const configuration = providerAwsSesConfiguration(input);
    if (!configuration) {
      throw new OutboundProviderConfigurationError(
        "CREDENTIALS_MISSING",
        input.provider,
      );
    }
    return createAwsSesAdapter({
      configuration,
      quotaCache: awsSesQuotas,
      ...(input.awsSesQuotaGuard
        ? { quotaGuard: input.awsSesQuotaGuard }
        : {}),
    });
  }

  throw new OutboundProviderConfigurationError(
    "ADAPTER_UNAVAILABLE",
    input.provider,
  );
}

export async function testConfiguredOutboundProvider(input: {
  environment?: Readonly<Record<string, string | undefined>>;
  orgId: string;
  provider: LiveOutboundProvider;
  runtime?: ProviderRuntime;
}): Promise<OutboundProviderConnectionDetails | null> {
  const adapter = createConfiguredOutboundProvider(input);
  try {
    return await adapter.testConnection();
  } finally {
    adapter.close?.();
  }
}

const MAX_CACHED_ADAPTERS = 100;

export function createEnvironmentOutboundRouter(input: {
  awsSesQuotaGuard?: AwsSesQuotaGuard;
  environment?: Readonly<Record<string, string | undefined>>;
  maxCachedAdapters?: number;
  runtime?: ProviderRuntime;
} = {}): OutboundAdapter & { close: () => void } {
  const adapters = new Map<string, OutboundProviderAdapter>();
  const maxCached =
    typeof input.maxCachedAdapters === "number" &&
    Number.isFinite(input.maxCachedAdapters)
      ? Math.max(1, Math.trunc(input.maxCachedAdapters))
      : MAX_CACHED_ADAPTERS;

  return {
    name: "environment-outbound-provider-router",
    close() {
      for (const adapter of adapters.values()) {
        try {
          adapter.close?.();
        } catch {
          // Best-effort cleanup across cached adapters.
        }
      }
      adapters.clear();
    },
    async send(message) {
      if (message.provider === "test-sink") {
        return testSinkAdapter.send(message);
      }
      const key = `${message.orgId}:${message.provider}`;
      let adapter = adapters.get(key);
      if (adapter) {
        adapters.delete(key);
        adapters.set(key, adapter);
      } else {
        try {
          adapter = createConfiguredOutboundProvider({
            ...(input.awsSesQuotaGuard
              ? { awsSesQuotaGuard: input.awsSesQuotaGuard }
              : {}),
            environment: input.environment,
            orgId: message.orgId,
            provider: message.provider,
            runtime: input.runtime,
          });
        } catch (error) {
          if (error instanceof OutboundProviderConfigurationError) {
            throw new OutboundDeliveryError({
              code: "provider_configuration_error",
              reason: providerConfigurationErrorMessage(error),
              // It had credentials when the email was accepted, so a deployment
              // probably lost them; the email waits for them to come back.
              retryable: error.code === "CREDENTIALS_MISSING",
            });
          }
          if (error instanceof Error && error.name === "SmtpConfigurationError") {
            throw new OutboundDeliveryError({
              code: "provider_configuration_error",
              reason: providerConfigurationErrorMessage(
                new OutboundProviderConfigurationError(
                  "CONFIGURATION_INVALID",
                  message.provider,
                ),
              ),
              retryable: false,
            });
          }
          throw error;
        }
        if (adapters.size >= maxCached) {
          const oldestKey = adapters.keys().next().value;
          if (oldestKey !== undefined) {
            const oldestAdapter = adapters.get(oldestKey);
            adapters.delete(oldestKey);
            try {
              oldestAdapter?.close?.();
            } catch {
              // Best-effort cleanup on eviction.
            }
          }
        }
        adapters.set(key, adapter);
      }
      return adapter.send(message);
    },
  };
}
