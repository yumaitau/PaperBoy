import { and, asc, eq, inArray, ne, sql } from "drizzle-orm";
import { db } from "@/db";
import { domainDkimKeys, domains, orgMembers } from "@/db/schema";
import { jsonChunks, jsonValuesChunk, type BatchStatement } from "@/lib/d1-bulk";
import {
  isOrgRole,
  requirePermission,
  rolesWithPermission,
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

function dkimRoleQuery(input: {
  actorUserId: string;
  domainId: string;
  orgId: string;
}) {
  return db
    .select({ domainId: domains.id, role: orgMembers.role })
    .from(orgMembers)
    .leftJoin(
      domains,
      and(eq(domains.id, input.domainId), eq(domains.orgId, orgMembers.orgId)),
    )
    .where(
      and(
        eq(orgMembers.orgId, input.orgId),
        eq(orgMembers.userId, input.actorUserId),
      ),
    )
    .limit(1);
}

function assertDkimRole(
  row: { domainId: string | null; role: string } | undefined,
  domainId: string,
): OrgRole {
  if (!row || !isOrgRole(row.role)) {
    throw new DomainError("MEMBERSHIP_REQUIRED");
  }

  requirePermission(row.role, "domains.manageDkim");

  if (!UUID_PATTERN.test(domainId) || !row.domainId) {
    throw new DomainError("DOMAIN_NOT_FOUND");
  }

  return row.role;
}

async function requireDkimRole(input: {
  actorUserId: string;
  domainId: string;
  orgId: string;
}): Promise<OrgRole> {
  const [row] = await dkimRoleQuery(input);
  return assertDkimRole(row, input.domainId);
}

/** SQL predicate: the domain still exists in this org. */
function domainInOrg(input: { domainId: string; orgId: string }) {
  return sql`exists (select 1 from ${domains}
    where ${eq(domains.id, input.domainId)} and ${domains.orgId} = ${input.orgId})`;
}

/** SQL predicate: the actor still holds domains.manageDkim in this org. */
function actorHasDkimRole(input: { actorUserId: string; orgId: string }) {
  return sql`exists (select 1 from ${orgMembers}
    where ${orgMembers.orgId} = ${input.orgId}
      and ${orgMembers.userId} = ${input.actorUserId}
      and ${inArray(orgMembers.role, rolesWithPermission("domains.manageDkim"))})`;
}

/**
 * Insert a pending key only while the actor still has permission, the domain
 * still belongs to the org, has no key in the forbidden states, and (when
 * `requireActive`) still has an active key. The partial unique index on
 * pending keys backs this up under concurrency.
 */
function insertPendingKeyStatement(input: {
  actorUserId: string;
  domainId: string;
  now?: Date;
  orgId: string;
  prepared: Awaited<ReturnType<typeof prepareEncryptedDkimKey>>;
  requireActive: boolean;
}) {
  const now = (input.now ?? new Date()).getTime();
  const activeGuard = input.requireActive
    ? sql`and exists (select 1 from ${domainDkimKeys}
        where ${eq(domainDkimKeys.domainId, input.domainId)}
          and ${domainDkimKeys.status} = 'active')
      and not exists (select 1 from ${domainDkimKeys}
        where ${eq(domainDkimKeys.domainId, input.domainId)}
          and ${domainDkimKeys.status} in ('pending', 'retiring'))`
    : sql`and not exists (select 1 from ${domainDkimKeys}
        where ${eq(domainDkimKeys.domainId, input.domainId)}
          and ${domainDkimKeys.status} <> 'retired')`;
  return db
    .values<[string]>(sql`
      insert into ${domainDkimKeys}
        (id, domain_id, selector, public_key, encrypted_private_key, status,
         dns_status, created_at, updated_at)
      select ${input.prepared.id}, ${input.domainId.toLowerCase()}, ${input.prepared.selector},
        ${input.prepared.publicKey}, ${input.prepared.encryptedPrivateKey},
        'pending', 'unchecked', ${now}, ${now}
      where ${actorHasDkimRole(input)} and ${domainInOrg(input)} ${activeGuard}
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

  const uniqueDomainIds = [...new Set(domainIds)];
  const domainChunks = jsonChunks(uniqueDomainIds);
  const queries: BatchStatement[] = domainChunks.map((chunk) =>
    db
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
      .where(sql`${domainDkimKeys.domainId} in ${jsonValuesChunk(chunk)}`)
      .orderBy(asc(domainDkimKeys.createdAt), asc(domainDkimKeys.id)),
  );
  const batched = (await db.batch(
    queries as [BatchStatement, ...BatchStatement[]],
  )) as Array<Array<Parameters<typeof normalizeDkimKeyRow>[0] & { domainId: string }>>;
  const rows = batched.flat();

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
  if (!UUID_PATTERN.test(input.domainId)) {
    await requireDkimRole(input);
    return;
  }

  const [[roleRow], [existing]] = await db.batch([
    dkimRoleQuery(input),
    db
      .select({ id: domainDkimKeys.id })
      .from(domainDkimKeys)
      .where(
        and(
          eq(domainDkimKeys.domainId, input.domainId),
          ne(domainDkimKeys.status, "retired"),
        ),
      )
      .limit(1),
  ]);
  assertDkimRole(roleRow, input.domainId);

  if (existing) {
    return;
  }

  const prepared = await prepareEncryptedDkimKey({
    domainId: input.domainId,
    encryptionKey: input.encryptionKey,
    now: input.now,
  });

  // Re-check access and insert atomically if the domain still has no current key.
  const [[currentRoleRow]] = await db.batch([
    dkimRoleQuery(input),
    insertPendingKeyStatement({
      actorUserId: input.actorUserId,
      domainId: input.domainId,
      now: input.now,
      orgId: input.orgId,
      prepared,
      requireActive: false,
    }),
  ]);
  assertDkimRole(currentRoleRow, input.domainId);
}

export async function rotateDomainDkim(input: {
  actorUserId: string;
  domainId: string;
  encryptionKey?: Buffer;
  now?: Date;
  orgId: string;
}): Promise<void> {
  if (!UUID_PATTERN.test(input.domainId)) {
    await requireDkimRole(input);
    return;
  }

  const [[roleRow], currentKeys] = await db.batch([
    dkimRoleQuery(input),
    db
      .select({ status: domainDkimKeys.status })
      .from(domainDkimKeys)
      .where(
        and(
          eq(domainDkimKeys.domainId, input.domainId),
          ne(domainDkimKeys.status, "retired"),
        ),
      ),
  ]);
  assertDkimRole(roleRow, input.domainId);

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

  // The insert is guarded on actor access and the state checked above (one
  // active key and no pending or retiring key), so a concurrent revocation or
  // rotation cannot add a second pending key. Report the reason if rejected.
  const [[currentRoleRow], inserted] = await db.batch([
    dkimRoleQuery(input),
    insertPendingKeyStatement({
      actorUserId: input.actorUserId,
      domainId: input.domainId,
      now: input.now,
      orgId: input.orgId,
      prepared,
      requireActive: true,
    }),
  ]);
  assertDkimRole(currentRoleRow, input.domainId);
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

  if (!UUID_PATTERN.test(input.domainId)) {
    await requireDkimRole(input);
    return;
  }

  // Check actor access, domain ownership, and rotation readiness in one atomic
  // batch: a concurrently demoted/removed actor or racing rotation leaves keys untouched.
  const [[roleRow], retired] = await db.batch([
    dkimRoleQuery(input),
    db
      .update(domainDkimKeys)
      .set({
        encryptedPrivateKey: null,
        retiredAt,
        status: "retired",
        updatedAt: retiredAt,
      })
      .where(
        and(
          eq(domainDkimKeys.domainId, input.domainId),
          eq(domainDkimKeys.status, "retiring"),
          actorHasDkimRole(input),
          domainInOrg(input),
          sql`exists (select 1 from ${domainDkimKeys} as active_key
            where active_key.domain_id = ${input.domainId.toLowerCase()} and active_key.status = 'active')`,
          sql`not exists (select 1 from ${domainDkimKeys} as pending_key
            where pending_key.domain_id = ${input.domainId.toLowerCase()} and pending_key.status = 'pending')`,
        ),
      )
      .returning({ id: domainDkimKeys.id }),
  ]);
  assertDkimRole(roleRow, input.domainId);

  if (retired.length === 0) {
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
  if (!UUID_PATTERN.test(input.domainId) || !UUID_PATTERN.test(input.orgId)) {
    throw new DomainError("DOMAIN_NOT_VERIFIED");
  }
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
