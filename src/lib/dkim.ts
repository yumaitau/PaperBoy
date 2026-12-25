import { and, asc, eq, ne, sql } from "drizzle-orm";
import { db } from "@/db";
import { domainDkimKeys, domains, orgMembers } from "@/db/schema";
import { jsonValues } from "@/lib/d1-bulk";
import {
  isOrgRole,
  requirePermission,
  type OrgRole,
} from "@/lib/authorization";
import {
  DkimError,
  configuredDkimEncryptionKey,
  decryptDkimPrivateKey,
  isDkimKeyStatus,
  prepareEncryptedDkimKey,
  signRawEmail,
  type DkimKeyStatus,
} from "@/lib/dkim-core";
import {
  DomainError,
  isDnsCheckStatus,
  type DnsCheckStatus,
} from "@/lib/domain-core";

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export type DkimKeyRecord = {
  activatedAt: Date | null;
  createdAt: Date;
  dnsStatus: DnsCheckStatus;
  id: string;
  lastCheckedAt: Date | null;
  publicKey: string;
  retiredAt: Date | null;
  selector: string;
  status: DkimKeyStatus;
  updatedAt: Date;
};

export function normalizeDkimKeyRow(row: {
  activatedAt: Date | null;
  createdAt: Date;
  dnsStatus: string;
  id: string;
  lastCheckedAt: Date | null;
  publicKey: string;
  retiredAt: Date | null;
  selector: string;
  status: string;
  updatedAt: Date;
}): DkimKeyRecord {
  return {
    ...row,
    dnsStatus: isDnsCheckStatus(row.dnsStatus) ? row.dnsStatus : "unchecked",
    status: isDkimKeyStatus(row.status) ? row.status : "retired",
  };
}

async function requireDkimRole(input: {
  actorUserId: string;
  domainId: string;
  orgId: string;
}): Promise<OrgRole> {
  const [membership] = await db
    .select({ role: orgMembers.role })
    .from(orgMembers)
    .where(
      and(
        eq(orgMembers.orgId, input.orgId),
        eq(orgMembers.userId, input.actorUserId),
      ),
    )
    .limit(1);

  if (!membership || !isOrgRole(membership.role)) {
    throw new DomainError("MEMBERSHIP_REQUIRED");
  }

  requirePermission(membership.role, "domains.manageDkim");

  if (!UUID_PATTERN.test(input.domainId)) {
    throw new DomainError("DOMAIN_NOT_FOUND");
  }

  const [domain] = await db
    .select({ id: domains.id })
    .from(domains)
    .where(and(eq(domains.id, input.domainId), eq(domains.orgId, input.orgId)))
    .limit(1);

  if (!domain) {
    throw new DomainError("DOMAIN_NOT_FOUND");
  }

  return membership.role;
}

/** SQL predicate: the domain still exists in this org. */
function domainInOrg(input: { domainId: string; orgId: string }) {
  return sql`exists (select 1 from ${domains}
    where ${domains.id} = ${input.domainId} and ${domains.orgId} = ${input.orgId})`;
}

/**
 * Insert a pending key only while the domain has no key in the states listed
 * in `forbidden` and (when `requireActive`) still has an active key. The
 * partial unique index on pending keys backs this up under concurrency.
 */
function insertPendingKeyStatement(input: {
  domainId: string;
  orgId: string;
  prepared: Awaited<ReturnType<typeof prepareEncryptedDkimKey>>;
  requireActive: boolean;
}) {
  const now = Date.now();
  const activeGuard = input.requireActive
    ? sql`and exists (select 1 from ${domainDkimKeys}
        where ${domainDkimKeys.domainId} = ${input.domainId}
          and ${domainDkimKeys.status} = 'active')
      and not exists (select 1 from ${domainDkimKeys}
        where ${domainDkimKeys.domainId} = ${input.domainId}
          and ${domainDkimKeys.status} in ('pending', 'retiring'))`
    : sql`and not exists (select 1 from ${domainDkimKeys}
        where ${domainDkimKeys.domainId} = ${input.domainId}
          and ${domainDkimKeys.status} <> 'retired')`;
  return db
    .values<[string]>(sql`
      insert into ${domainDkimKeys}
        (id, domain_id, selector, public_key, encrypted_private_key, status,
         dns_status, created_at, updated_at)
      select ${input.prepared.id}, ${input.domainId}, ${input.prepared.selector},
        ${input.prepared.publicKey}, ${input.prepared.encryptedPrivateKey},
        'pending', 'unchecked', ${now}, ${now}
      where ${domainInOrg(input)} ${activeGuard}
      returning ${domainDkimKeys.id}
    `);
}

export async function dkimKeysByDomainIds(
  domainIds: string[],
): Promise<Map<string, DkimKeyRecord[]>> {
  const byDomain = new Map<string, DkimKeyRecord[]>();

  if (domainIds.length === 0) {
    return byDomain;
  }

  const rows = await db
    .select({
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
    })
    .from(domainDkimKeys)
    .where(sql`${domainDkimKeys.domainId} in ${jsonValues(domainIds)}`)
    .orderBy(asc(domainDkimKeys.createdAt), asc(domainDkimKeys.id));

  for (const row of rows) {
    const normalized = normalizeDkimKeyRow(row);
    const keys = byDomain.get(row.domainId) ?? [];
    keys.push(normalized);
    byDomain.set(row.domainId, keys);
  }

  return byDomain;
}

export async function setupDomainDkim(input: {
  actorUserId: string;
  domainId: string;
  encryptionKey?: Buffer;
  now?: Date;
  orgId: string;
}): Promise<void> {
  await requireDkimRole(input);

  const [existing] = await db
    .select({ id: domainDkimKeys.id })
    .from(domainDkimKeys)
    .where(
      and(
        eq(domainDkimKeys.domainId, input.domainId),
        ne(domainDkimKeys.status, "retired"),
      ),
    )
    .limit(1);

  if (existing) {
    return;
  }

  const prepared = await prepareEncryptedDkimKey({
    domainId: input.domainId,
    encryptionKey: input.encryptionKey,
    now: input.now,
  });

  // Re-check access, then insert only if the domain still has no current key.
  await requireDkimRole(input);
  await insertPendingKeyStatement({
    domainId: input.domainId,
    orgId: input.orgId,
    prepared,
    requireActive: false,
  });
}

export async function rotateDomainDkim(input: {
  actorUserId: string;
  domainId: string;
  encryptionKey?: Buffer;
  now?: Date;
  orgId: string;
}): Promise<void> {
  await requireDkimRole(input);
  const currentKeys = await db
    .select({ status: domainDkimKeys.status })
    .from(domainDkimKeys)
    .where(
      and(
        eq(domainDkimKeys.domainId, input.domainId),
        ne(domainDkimKeys.status, "retired"),
      ),
    );

  if (!currentKeys.some((key) => key.status === "active")) {
    throw new DkimError("KEY_NOT_ACTIVE");
  }

  if (currentKeys.some((key) => key.status !== "active")) {
    throw new DkimError("ROTATION_PENDING");
  }

  const prepared = await prepareEncryptedDkimKey({
    domainId: input.domainId,
    encryptionKey: input.encryptionKey,
    now: input.now,
  });

  // The insert is guarded on the state checked above (one active key and no
  // pending or retiring key), so a concurrent rotation cannot add a second
  // pending key. Report the reason if the guard rejected it.
  await requireDkimRole(input);
  const inserted = await insertPendingKeyStatement({
    domainId: input.domainId,
    orgId: input.orgId,
    prepared,
    requireActive: true,
  });
  if (inserted.length > 0) return;

  const keys = await db
    .select({ status: domainDkimKeys.status })
    .from(domainDkimKeys)
    .where(
      and(
        eq(domainDkimKeys.domainId, input.domainId),
        ne(domainDkimKeys.status, "retired"),
      ),
    );
  if (!keys.some((key) => key.status === "active")) {
    throw new DkimError("KEY_NOT_ACTIVE");
  }
  throw new DkimError("ROTATION_PENDING");
}

export async function finalizeDomainDkimRotation(input: {
  actorUserId: string;
  domainId: string;
  now?: Date;
  orgId: string;
}): Promise<void> {
  const retiredAt = input.now ?? new Date();

  await requireDkimRole(input);
  const keys = await db
    .select({ id: domainDkimKeys.id, status: domainDkimKeys.status })
    .from(domainDkimKeys)
    .where(
      and(
        eq(domainDkimKeys.domainId, input.domainId),
        ne(domainDkimKeys.status, "retired"),
      ),
    );

  if (
    keys.some((key) => key.status === "pending") ||
    !keys.some((key) => key.status === "active")
  ) {
    throw new DkimError("ROTATION_NOT_READY");
  }

  const retiring = keys.find((key) => key.status === "retiring");

  if (!retiring) {
    throw new DkimError("ROTATION_NOT_READY");
  }

  // Guarded on the same readiness: still retiring, an active key present and
  // no pending key, so a racing rotation leaves the key in place.
  const [retired] = await db
    .update(domainDkimKeys)
    .set({
      encryptedPrivateKey: null,
      retiredAt,
      status: "retired",
      updatedAt: retiredAt,
    })
    .where(
      and(
        eq(domainDkimKeys.id, retiring.id),
        eq(domainDkimKeys.domainId, input.domainId),
        eq(domainDkimKeys.status, "retiring"),
        domainInOrg(input),
        sql`exists (select 1 from ${domainDkimKeys} as active_key
          where active_key.domain_id = ${input.domainId} and active_key.status = 'active')`,
        sql`not exists (select 1 from ${domainDkimKeys} as pending_key
          where pending_key.domain_id = ${input.domainId} and pending_key.status = 'pending')`,
      ),
    )
    .returning({ id: domainDkimKeys.id });

  if (!retired) {
    throw new DkimError("ROTATION_NOT_READY");
  }
}

export async function signOutboundMessage(input: {
  domainId: string;
  encryptionKey?: Buffer;
  now?: Date;
  orgId: string;
  rawMessage: Buffer | string;
}): Promise<Buffer> {
  const [key] = await db
    .select({
      domain: domains.name,
      encryptedPrivateKey: domainDkimKeys.encryptedPrivateKey,
      id: domainDkimKeys.id,
      selector: domainDkimKeys.selector,
    })
    .from(domains)
    .innerJoin(
      domainDkimKeys,
      and(
        eq(domainDkimKeys.domainId, domains.id),
        eq(domainDkimKeys.status, "active"),
      ),
    )
    .where(
      and(
        eq(domains.id, input.domainId),
        eq(domains.orgId, input.orgId),
        eq(domains.status, "verified"),
      ),
    )
    .limit(1);

  if (!key?.encryptedPrivateKey) {
    throw new DomainError("DOMAIN_NOT_VERIFIED");
  }

  const privateKey = decryptDkimPrivateKey({
    context: { domainId: input.domainId, keyId: key.id },
    encryptedPrivateKey: key.encryptedPrivateKey,
    encryptionKey: input.encryptionKey ?? configuredDkimEncryptionKey(),
  });

  return signRawEmail({
    domain: key.domain,
    now: input.now,
    privateKey,
    rawMessage: input.rawMessage,
    selector: key.selector,
  });
}
