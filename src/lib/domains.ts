import { randomUUID } from "node:crypto";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { db } from "@/db";
import { domainDkimKeys, domains, orgMembers, orgs } from "@/db/schema";
import { jsonValues } from "@/lib/d1-bulk";
import type { ApiKeyEnvironment } from "@/lib/api-key-crypto";
import {
  DEFAULT_SPF_RECORD,
  DomainError,
  buildDkimDnsRecord,
  buildDomainDnsRecords,
  checkDomainDnsRecord,
  decideDkimVerification,
  domainDeliveryMode,
  isDomainStatus,
  normalizeDnsChecks,
  normalizeSendingDomain,
  verifyDomainDns,
  type DomainDnsCheckSnapshot,
  type DomainDnsRecord,
  type DomainStatus,
  type TxtResolver,
} from "@/lib/domain-core";
import {
  dkimDnsValue,
  prepareEncryptedDkimKey,
} from "@/lib/dkim-core";
import {
  normalizeDkimKeyRow,
  type DkimKeyRecord,
} from "@/lib/dkim";
import {
  isOrgRole,
  requirePermission,
  rolesWithPermission,
  type OrgPermission,
  type OrgRole,
} from "@/lib/authorization";
import {
  OutboundProviderConfigurationError,
  providerManagesSenderIdentity,
  requireProviderConfigured,
} from "@/lib/outbound-provider-configuration";
import { isLiveOutboundProvider } from "@/lib/outbound-provider-core";
import { providerVerifiedSenderDomains } from "@/lib/provider-sender-identities";
import { isPostgresErrorCode } from "@/lib/postgres-errors";
import { resolveTxtOverHttps } from "@/lib/dns-over-https";

export { DomainError } from "@/lib/domain-core";
export type { DomainErrorCode } from "@/lib/domain-core";

export type SendingDomainRecord = {
  clickTrackingEnabled: boolean;
  clickTrackingSubdomain: string | null;
  createdAt: Date;
  dkimKeys: DkimKeyRecord[];
  dnsChecks: DomainDnsCheckSnapshot;
  id: string;
  lastCheckedAt: Date | null;
  name: string;
  status: DomainStatus;
  updatedAt: Date;
  verificationToken: string;
  verifiedAt: Date | null;
};

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

type DomainAccess = SendingDomainRecord & { role: OrgRole };

function isUniqueViolation(error: unknown): boolean {
  return isPostgresErrorCode(error, "23505");
}

const MAX_SPF_RECORD_LENGTH = 2048;

export function configuredSpfRecord(): string {
  const raw = process.env.PAPERBOY_SPF_RECORD;

  if (raw === undefined) {
    return DEFAULT_SPF_RECORD;
  }

  if (/[\u0000-\u001f\u007f]/.test(raw)) {
    throw new DomainError("DNS_CONFIGURATION_INVALID");
  }

  const configured = raw.trim();

  if (!configured) {
    return DEFAULT_SPF_RECORD;
  }

  if (
    configured.length > MAX_SPF_RECORD_LENGTH ||
    !/^v=spf1(?:\s|$)/i.test(configured)
  ) {
    throw new DomainError("DNS_CONFIGURATION_INVALID");
  }

  return configured;
}

function normalizeDomainRow(
  row: {
    clickTrackingEnabled?: boolean | null;
    clickTrackingSubdomain?: string | null;
    createdAt: Date;
    dnsChecks: unknown;
    id: string;
    lastCheckedAt: Date | null;
    name: string;
    status: string;
    updatedAt: Date;
    verificationToken: string;
    verifiedAt: Date | null;
  },
  dkimKeys: DkimKeyRecord[] = [],
): SendingDomainRecord {
  return {
    ...row,
    clickTrackingEnabled: row.clickTrackingEnabled === true,
    clickTrackingSubdomain: row.clickTrackingSubdomain ?? null,
    dkimKeys,
    dnsChecks: normalizeDnsChecks(row.dnsChecks),
    status: isDomainStatus(row.status) ? row.status : "pending",
  };
}

const domainSelection = {
  clickTrackingEnabled: domains.clickTrackingEnabled,
  clickTrackingSubdomain: domains.clickTrackingSubdomain,
  createdAt: domains.createdAt,
  dnsChecks: domains.dnsChecks,
  id: domains.id,
  lastCheckedAt: domains.lastCheckedAt,
  name: domains.name,
  status: domains.status,
  updatedAt: domains.updatedAt,
  verificationToken: domains.verificationToken,
  verifiedAt: domains.verifiedAt,
};

const dkimKeySelection = {
  activatedAt: domainDkimKeys.activatedAt,
  createdAt: domainDkimKeys.createdAt,
  dnsStatus: domainDkimKeys.dnsStatus,
  domainId: domainDkimKeys.domainId,
  id: domainDkimKeys.id,
  lastCheckedAt: domainDkimKeys.lastCheckedAt,
  publicKey: domainDkimKeys.publicKey,
  retiredAt: domainDkimKeys.retiredAt,
  selector: domainDkimKeys.selector,
  status: domainDkimKeys.status,
  updatedAt: domainDkimKeys.updatedAt,
};

function membershipQuery(input: { actorUserId: string; orgId: string }) {
  return db
    .select({ role: orgMembers.role })
    .from(orgMembers)
    .where(
      and(
        eq(orgMembers.orgId, input.orgId),
        eq(orgMembers.userId, input.actorUserId),
      ),
    )
    .limit(1);
}

function assertOrganizationRole(
  membership: { role: string } | undefined,
  permission: OrgPermission,
): OrgRole {
  if (!membership || !isOrgRole(membership.role)) {
    throw new DomainError("MEMBERSHIP_REQUIRED");
  }

  requirePermission(membership.role, permission);
  return membership.role;
}

async function requireOrganizationRole(input: {
  actorUserId: string;
  orgId: string;
  permission: OrgPermission;
}): Promise<OrgRole> {
  const [membership] = await membershipQuery(input);
  return assertOrganizationRole(membership, input.permission);
}

async function getDomainAccess(input: {
  actorUserId: string;
  domainId: string;
  orgId: string;
  permission: OrgPermission;
}): Promise<DomainAccess> {
  if (!UUID_PATTERN.test(input.domainId)) {
    await requireOrganizationRole({
      actorUserId: input.actorUserId,
      orgId: input.orgId,
      permission: input.permission,
    });
    throw new DomainError("DOMAIN_NOT_FOUND");
  }

  const [[membership], [row], keyRows] = await db.batch([
    membershipQuery(input),
    db
      .select(domainSelection)
      .from(domains)
      .where(and(eq(domains.id, input.domainId), eq(domains.orgId, input.orgId)))
      .limit(1),
    db
      .select(dkimKeySelection)
      .from(domainDkimKeys)
      .where(eq(domainDkimKeys.domainId, input.domainId))
      .orderBy(asc(domainDkimKeys.createdAt), asc(domainDkimKeys.id)),
  ]);

  const role = assertOrganizationRole(membership, input.permission);

  if (!row) {
    throw new DomainError("DOMAIN_NOT_FOUND");
  }

  return {
    ...normalizeDomainRow(row, keyRows.map(normalizeDkimKeyRow)),
    role,
  };
}

function currentSigningKey(domain: SendingDomainRecord): DkimKeyRecord | undefined {
  const keys = domain.dkimKeys.filter((key) => key.status !== "retired");
  return (
    keys.find((key) => key.status === "active") ??
    keys.find((key) => key.status === "pending")
  );
}

function domainVerificationRecords(
  domain: SendingDomainRecord,
): DomainDnsRecord[] {
  const primary = currentSigningKey(domain);

  return buildDomainDnsRecords({
    dkim: primary
      ? {
          selector: primary.selector,
          value: dkimDnsValue(primary.publicKey),
        }
      : null,
    domain: domain.name,
    spfValue: configuredSpfRecord(),
    verificationToken: domain.verificationToken,
  });
}

export function domainDnsRecords(domain: SendingDomainRecord): DomainDnsRecord[] {
  const keys = domain.dkimKeys.filter((key) => key.status !== "retired");
  const primary = currentSigningKey(domain);
  const records = domainVerificationRecords(domain);
  const primaryRecord = records.find((record) => record.key === "dkim");

  if (primaryRecord && primary) {
    primaryRecord.lifecycle = primary.status;
    primaryRecord.status = primary.dnsStatus;
  }

  const extraRecords = keys
    .filter((key) => key.id !== primary?.id)
    .map((key) =>
      buildDkimDnsRecord({
        description:
          key.status === "pending"
            ? "Publish this next selector. The active key stays in place until it matches."
            : "Keep this retiring selector published until rotation is finalised.",
        domain: domain.name,
        lifecycle: key.status,
        required: false,
        selector: key.selector,
        status: key.dnsStatus,
        value: dkimDnsValue(key.publicKey),
      }),
    );
  const dmarcIndex = records.findIndex((record) => record.key === "dmarc");
  records.splice(dmarcIndex >= 0 ? dmarcIndex : records.length, 0, ...extraRecords);

  return records;
}

export async function createDomain(input: {
  actorUserId: string;
  name: unknown;
  orgId: string;
}): Promise<SendingDomainRecord> {
  await requireOrganizationRole({
    actorUserId: input.actorUserId,
    orgId: input.orgId,
    permission: "domains.create",
  });

  const name = normalizeSendingDomain(input.name);

  if (!name) {
    throw new DomainError("INVALID_DOMAIN");
  }

  const domainId = randomUUID();
  const verificationToken = randomUUID();
  const preparedKey = await prepareEncryptedDkimKey({ domainId });
  const now = new Date();
  const actorCanCreate = sql`exists (select 1 from ${orgMembers}
    where ${orgMembers.orgId} = ${input.orgId}
      and ${orgMembers.userId} = ${input.actorUserId}
      and ${inArray(orgMembers.role, rolesWithPermission("domains.create"))})`;

  try {
    // Re-check actor permission atomically with both inserts so a membership
    // change during RSA key generation cannot create an unauthorised domain.
    const [[membership], , , [created], [createdKey]] = await db.batch([
      membershipQuery(input),
      db.run(sql`
        insert into ${domains}
          (id, org_id, name, status, verification_token, click_tracking_enabled, created_at, updated_at)
        select ${domainId}, ${input.orgId}, ${name}, 'pending', ${verificationToken}, 0,
               ${now.getTime()}, ${now.getTime()}
        where ${actorCanCreate}
      `),
      db.run(sql`
        insert into ${domainDkimKeys}
          (id, domain_id, selector, public_key, encrypted_private_key, status, dns_status, created_at, updated_at)
        select ${preparedKey.id}, ${domains.id}, ${preparedKey.selector}, ${preparedKey.publicKey},
               ${preparedKey.encryptedPrivateKey}, 'pending', 'unchecked',
               ${now.getTime()}, ${now.getTime()}
        from ${domains}
        where ${domains.id} = ${domainId}
          and ${domains.orgId} = ${input.orgId}
          and ${actorCanCreate}
      `),
      db
        .select(domainSelection)
        .from(domains)
        .where(eq(domains.id, domainId))
        .limit(1),
      db
        .select(dkimKeySelection)
        .from(domainDkimKeys)
        .where(eq(domainDkimKeys.id, preparedKey.id))
        .limit(1),
    ]);
    assertOrganizationRole(membership, "domains.create");

    if (!created) {
      throw new DomainError("DOMAIN_NOT_FOUND");
    }
    return normalizeDomainRow(
      created,
      createdKey ? [normalizeDkimKeyRow(createdKey)] : [],
    );
  } catch (error) {
    if (isUniqueViolation(error)) {
      throw new DomainError("DOMAIN_EXISTS");
    }

    throw error;
  }
}

export async function listDomains(input: {
  actorUserId: string;
  orgId: string;
}): Promise<SendingDomainRecord[]> {
  const [[membership], rows, keyRows] = await db.batch([
    membershipQuery(input),
    db
      .select(domainSelection)
      .from(domains)
      .where(eq(domains.orgId, input.orgId))
      .orderBy(asc(domains.name), asc(domains.id)),
    db
      .select(dkimKeySelection)
      .from(domainDkimKeys)
      .innerJoin(domains, eq(domains.id, domainDkimKeys.domainId))
      .where(eq(domains.orgId, input.orgId))
      .orderBy(asc(domainDkimKeys.createdAt), asc(domainDkimKeys.id)),
  ]);
  assertOrganizationRole(membership, "domains.read");

  const keys = new Map<string, DkimKeyRecord[]>();
  for (const keyRow of keyRows) {
    const normalized = normalizeDkimKeyRow(keyRow);
    const list = keys.get(keyRow.domainId) ?? [];
    list.push(normalized);
    keys.set(keyRow.domainId, list);
  }
  return rows.map((row) => normalizeDomainRow(row, keys.get(row.id) ?? []));
}

export async function getDomain(input: {
  actorUserId: string;
  domainId: string;
  orgId: string;
}): Promise<SendingDomainRecord> {
  const { role: _role, ...domain } = await getDomainAccess({
    ...input,
    permission: "domains.read",
  });

  return domain;
}

export async function verifyDomain(input: {
  actorUserId: string;
  domainId: string;
  orgId: string;
  resolveTxt?: TxtResolver;
}) {
  const domain = await getDomainAccess({
    ...input,
    permission: "domains.verify",
  });
  const resolver = input.resolveTxt ?? resolveTxtOverHttps;
  const verificationRecords = domainVerificationRecords(domain);
  const result = await verifyDomainDns(verificationRecords, resolver);
  const primary = currentSigningKey(domain);
  const currentKeys = domain.dkimKeys.filter((key) => key.status !== "retired");
  const keyChecks = new Map(
    await Promise.all(
      currentKeys.map(async (key) => [
        key.id,
        key.id === primary?.id
          ? result.checks.dkim
          : await checkDomainDnsRecord(
              buildDkimDnsRecord({
                domain: domain.name,
                required: false,
                selector: key.selector,
                value: dkimDnsValue(key.publicKey),
              }),
              resolver,
            ),
      ] as const),
    ),
  );
  const active = currentKeys.find((key) => key.status === "active");
  const pending = currentKeys.find((key) => key.status === "pending");
  const infrastructureMatched =
    result.checks.ownership === "matched" && result.checks.spf === "matched";
  const { activatePending, dkimCheck, verified } = decideDkimVerification({
    active: active ? keyChecks.get(active.id) ?? "unchecked" : null,
    infrastructureMatched,
    pending: pending ? keyChecks.get(pending.id) ?? "pending" : null,
  });
  const checkedAt = new Date();
  const status: DomainStatus = verified ? "verified" : "pending";
  // A lookup that failed says nothing about the domain. Only an answer that a record
  // is missing takes away what has been proven, and with it the domain's mail.
  const undecided =
    !verified &&
    domain.status === "verified" &&
    [result.checks.ownership, result.checks.spf, dkimCheck].every(
      (check) => check === "matched" || check === "error",
    );
  const actorCanVerify = sql`exists (select 1 from ${orgMembers}
    where ${orgMembers.orgId} = ${input.orgId}
      and ${orgMembers.userId} = ${input.actorUserId}
      and ${inArray(orgMembers.role, rolesWithPermission("domains.verify"))})`;

  // The DNS checks ran against `currentKeys`. Re-check actor permission and
  // apply every write in one atomic D1 batch, guarded on both `actorCanVerify`
  // and the domain's non-retired key set still being exactly that set (same
  // IDs and states): if access was revoked or a rotation/finalisation raced
  // the lookup, no write applies.
  const keySetUnchanged = sql`(select count(*) from ${domainDkimKeys}
      where ${eq(domainDkimKeys.domainId, input.domainId)}
        and ${domainDkimKeys.status} <> 'retired') = ${currentKeys.length}
    and (select count(*) from ${domainDkimKeys}
      where ${eq(domainDkimKeys.domainId, input.domainId)}
        and ${domainDkimKeys.status} <> 'retired'
        and ${currentKeys.length > 0
          ? sql`(${domainDkimKeys.id} || ':' || ${domainDkimKeys.status}) in (${sql.join(
              currentKeys.map((key) => sql`${`${key.id}:${key.status}`}`),
              sql`, `,
            )})`
          : sql`0`}) = ${currentKeys.length}`;

  const statements: Parameters<typeof db.batch>[0][number][] = [
    membershipQuery({
      actorUserId: input.actorUserId,
      orgId: input.orgId,
    }),
  ];
  for (const [keyId, dnsStatus] of keyChecks) {
    statements.push(
      db
        .update(domainDkimKeys)
        .set({ dnsStatus, lastCheckedAt: checkedAt, updatedAt: checkedAt })
        .where(
          and(
            eq(domainDkimKeys.id, keyId),
            eq(domainDkimKeys.domainId, input.domainId),
            actorCanVerify,
            keySetUnchanged,
          ),
        ),
    );
  }

  if (activatePending && pending) {
    // Promote pending -> active and demote active -> retiring together. The
    // demotion runs first so the partial unique index on active keys holds.
    // Both are guarded on actor permission and the pre-promotion key set; the
    // promotion re-checks the demotion happened (or no active key existed)
    // instead of reusing the set guard, which the demotion itself just invalidated.
    if (active) {
      statements.push(
        db
          .update(domainDkimKeys)
          .set({ status: "retiring", updatedAt: checkedAt })
          .where(
            and(
              eq(domainDkimKeys.id, active.id),
              eq(domainDkimKeys.domainId, input.domainId),
              eq(domainDkimKeys.status, "active"),
              actorCanVerify,
              keySetUnchanged,
            ),
          ),
      );
    }

    statements.push(
      db
        .update(domainDkimKeys)
        .set({
          activatedAt: checkedAt,
          status: "active",
          updatedAt: checkedAt,
        })
        .where(
          and(
            eq(domainDkimKeys.id, pending.id),
            eq(domainDkimKeys.domainId, input.domainId),
            eq(domainDkimKeys.status, "pending"),
            actorCanVerify,
            active
              ? sql`exists (select 1 from ${domainDkimKeys} as demoted
                  where demoted.id = ${active.id}
                    and demoted.status = 'retiring'
                    and demoted.updated_at = ${checkedAt.getTime()})`
              : keySetUnchanged,
          ),
        ),
    );
  }

  // The domain update runs last. Its guard is "every DKIM write above applied
  // or was unnecessary": the key set now matches what this verification
  // intended to leave behind.
  const expectedAfter = currentKeys.map((key) => ({
    id: key.id,
    status:
      activatePending && pending
        ? key.id === pending.id
          ? "active"
          : key.id === active?.id
            ? "retiring"
            : key.status
        : key.status,
  }));
  const keySetAsIntended = sql`(select count(*) from ${domainDkimKeys}
      where ${eq(domainDkimKeys.domainId, input.domainId)}
        and ${domainDkimKeys.status} <> 'retired') = ${expectedAfter.length}
    and (select count(*) from ${domainDkimKeys}
      where ${eq(domainDkimKeys.domainId, input.domainId)}
        and ${domainDkimKeys.status} <> 'retired'
        and ${expectedAfter.length > 0
          ? sql`(${domainDkimKeys.id} || ':' || ${domainDkimKeys.status}) in (${sql.join(
              expectedAfter.map((key) => sql`${`${key.id}:${key.status}`}`),
              sql`, `,
            )})`
          : sql`0`}) = ${expectedAfter.length}
    ${keyChecks.size > 0
      ? sql`and (select count(*) from ${domainDkimKeys}
          where ${domainDkimKeys.id} in ${jsonValues([...keyChecks.keys()])}
            and ${domainDkimKeys.lastCheckedAt} = ${checkedAt.getTime()}) = ${keyChecks.size}`
      : sql``}`;

  statements.push(
    db
      .update(domains)
      .set({
        dnsChecks: { ...result.checks, dkim: dkimCheck },
        lastCheckedAt: checkedAt,
        updatedAt: checkedAt,
        ...(undecided
          ? {}
          : {
              status,
              verifiedAt: verified
                ? sql`coalesce(${domains.verifiedAt}, ${checkedAt.getTime()})`
                : null,
            }),
      })
      .where(
        and(
          eq(domains.id, input.domainId),
          eq(domains.orgId, input.orgId),
          actorCanVerify,
          keySetAsIntended,
        ),
      )
      .returning(domainSelection),
    db
      .select(dkimKeySelection)
      .from(domainDkimKeys)
      .where(eq(domainDkimKeys.domainId, input.domainId))
      .orderBy(asc(domainDkimKeys.createdAt), asc(domainDkimKeys.id)),
  );

  const results = await db.batch(
    statements as [
      Parameters<typeof db.batch>[0][number],
      ...Parameters<typeof db.batch>[0][number][],
    ],
  );
  const [membership] = results[0] as Array<{ role: string }>;
  assertOrganizationRole(membership, "domains.verify");

  const [updated] = results[results.length - 2] as Array<{
    clickTrackingEnabled: boolean;
    clickTrackingSubdomain: string | null;
    createdAt: Date;
    dnsChecks: DomainDnsCheckSnapshot | null;
    id: string;
    lastCheckedAt: Date | null;
    name: string;
    status: string;
    updatedAt: Date;
    verificationToken: string;
    verifiedAt: Date | null;
  }>;

  if (!updated) {
    throw new DomainError("DOMAIN_NOT_FOUND");
  }

  const keyRows = results[results.length - 1] as Array<
    Parameters<typeof normalizeDkimKeyRow>[0]
  >;
  const savedDomain = normalizeDomainRow(
    updated,
    keyRows.map(normalizeDkimKeyRow),
  );
  return { domain: savedDomain, records: domainDnsRecords(savedDomain) };
}

export async function deleteDomain(input: {
  actorUserId: string;
  domainId: string;
  orgId: string;
}): Promise<void> {
  if (!UUID_PATTERN.test(input.domainId)) {
    await requireOrganizationRole({
      actorUserId: input.actorUserId,
      orgId: input.orgId,
      permission: "domains.delete",
    });
    throw new DomainError("DOMAIN_NOT_FOUND");
  }

  const [[membership], [deleted]] = await db.batch([
    membershipQuery(input),
    db
      .delete(domains)
      .where(
        and(
          eq(domains.id, input.domainId),
          eq(domains.orgId, input.orgId),
          sql`exists (select 1 from ${orgMembers}
            where ${orgMembers.orgId} = ${input.orgId}
              and ${orgMembers.userId} = ${input.actorUserId}
              and ${inArray(orgMembers.role, rolesWithPermission("domains.delete"))})`,
        ),
      )
      .returning({ id: domains.id }),
  ]);
  assertOrganizationRole(membership, "domains.delete");

  if (!deleted) {
    throw new DomainError("DOMAIN_NOT_FOUND");
  }
}

type ProviderSenderDomainResolver = typeof providerVerifiedSenderDomains;

export async function authorizeSendingDomain(
  input: {
    environment: ApiKeyEnvironment;
    fromDomain: unknown;
    orgId: string;
    providerEnvironment?: Readonly<Record<string, string | undefined>>;
  },
  dependencies: {
    providerSenderDomains?: ProviderSenderDomainResolver;
  } = {},
) {
  const name = normalizeSendingDomain(input.fromDomain);

  if (!name) {
    throw new DomainError("INVALID_DOMAIN");
  }

  if (input.environment === "test") {
    return {
      domainId: null,
      mode: "test-sink" as const,
      name,
      provider: "test-sink" as const,
    };
  }

  const [[organization], [domain]] = await db.batch([
    db
      .select({ provider: orgs.outboundProvider })
      .from(orgs)
      .where(eq(orgs.id, input.orgId))
      .limit(1),
    db
      .select({
        // Aliased: D1 batch rows are keyed by column name, so two "id" columns
        // would collapse and shift every field after them.
        dkimKeyId: sql<string | null>`${domainDkimKeys.id}`.as("dkim_key_id"),
        id: domains.id,
        overrideProvider: domains.outboundProvider,
        status: domains.status,
      })
      .from(domains)
      .leftJoin(
        domainDkimKeys,
        and(
          eq(domainDkimKeys.domainId, domains.id),
          eq(domainDkimKeys.status, "active"),
        ),
      )
      .where(and(eq(domains.orgId, input.orgId), eq(domains.name, name)))
      .limit(1),
  ]);

  if (!organization) throw new DomainError("DOMAIN_NOT_VERIFIED");

  const provider = isLiveOutboundProvider(domain?.overrideProvider)
    ? domain.overrideProvider
    : isLiveOutboundProvider(organization.provider)
      ? organization.provider
      : "smtp";
  requireProviderConfigured({
    environment: input.providerEnvironment,
    orgId: input.orgId,
    provider,
  });

  // A domain PaperBoy itself verified (DNS ownership + active DKIM) is always
  // allowed. Providers that own sender identity can additionally allow domains
  // they verified/onboarded (SES identities, Cloudflare Email Sending domains).
  const locallyVerified =
    Boolean(domain) &&
    domainDeliveryMode(input.environment, domain!.status, Boolean(domain!.dkimKeyId)) ===
      "live";
  if (
    providerManagesSenderIdentity({ provider }) &&
    !(provider === "cloudflare-email" && locallyVerified)
  ) {
    let verifiedDomains: string[];
    try {
      verifiedDomains = await (
        dependencies.providerSenderDomains ?? providerVerifiedSenderDomains
      )({
        environment: input.providerEnvironment,
        orgId: input.orgId,
        provider,
      });
    } catch (error) {
      if (error instanceof OutboundProviderConfigurationError) throw error;
      throw new OutboundProviderConfigurationError(
        "CONNECTION_FAILED",
        provider,
      );
    }
    if (!verifiedDomains.includes(name)) {
      throw new DomainError("DOMAIN_NOT_VERIFIED");
    }
    return {
      domainId: domain?.id ?? null,
      mode: "live" as const,
      name,
      provider,
    };
  }

  if (
    !domain ||
    domainDeliveryMode(
      input.environment,
      domain.status,
      Boolean(domain.dkimKeyId),
    ) !== "live"
  ) {
    throw new DomainError("DOMAIN_NOT_VERIFIED");
  }

  return { domainId: domain.id, mode: "live" as const, name, provider };
}
