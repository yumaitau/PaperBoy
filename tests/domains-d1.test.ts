import "./support/d1-test-env";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { and, eq } from "drizzle-orm";
import { installTestDatabase, type LocalDatabase } from "../src/db/local";
import { interleaveBeforeNextBatch } from "./d1-test-helpers";
import { domainDkimKeys, domains, orgMembers, orgs, users } from "../src/db/schema";
import { dkimDnsValue } from "../src/lib/dkim-core";
import {
  dkimKeysByDomainIds,
  finalizeDomainDkimRotation,
  rotateDomainDkim,
  setupDomainDkim,
} from "../src/lib/dkim";
import {
  configuredSpfRecord,
  createDomain,
  deleteDomain,
  verifyDomain,
} from "../src/lib/domains";

let local: LocalDatabase;
const priorKey = process.env.PAPERBOY_DKIM_ENCRYPTION_KEY;
beforeEach(() => {
  process.env.PAPERBOY_DKIM_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString("base64");
  local = installTestDatabase();
});
afterEach(() => {
  local.close();
  if (priorKey === undefined) delete process.env.PAPERBOY_DKIM_ENCRYPTION_KEY;
  else process.env.PAPERBOY_DKIM_ENCRYPTION_KEY = priorKey;
});

async function seed() {
  const { db } = local;
  const orgId = crypto.randomUUID();
  const ownerId = crypto.randomUUID();
  const memberId = crypto.randomUUID();
  await db.insert(orgs).values({ id: orgId, name: "Domains" });
  await db.insert(users).values([ownerId, memberId].map((id) => ({
    email: `${id}@example.com`, id, name: "Domain tester",
  })));
  await db.insert(orgMembers).values([
    { orgId, role: "owner", userId: ownerId },
    { orgId, role: "member", userId: memberId },
  ]);
  return { memberId, orgId, ownerId };
}

async function nonRetiredKeys(domainId: string) {
  const rows = await local.db
    .select()
    .from(domainDkimKeys)
    .where(eq(domainDkimKeys.domainId, domainId));
  return rows.filter((row) => row.status !== "retired");
}

/** A resolver that publishes the given DKIM keys plus ownership and SPF. */
function resolverFor(domain: { name: string; verificationToken: string }, keys: { selector: string; publicKey: string }[]) {
  const records = new Map<string, string[][]>([
    [`_paperboy.${domain.name}`, [[`paperboy-verification=${domain.verificationToken}`]]],
    [domain.name, [[configuredSpfRecord()]]],
  ]);
  for (const key of keys) {
    records.set(`${key.selector}._domainkey.${domain.name}`, [[dkimDnsValue(key.publicKey)]]);
  }
  return async (hostname: string) => {
    const answer = records.get(hostname);
    if (!answer) throw Object.assign(new Error("not found"), { code: "ENOTFOUND" });
    return answer;
  };
}

test("domain lifecycle: create, verify via injected resolver, rotate, promote, finalise", async () => {
  const { memberId, orgId, ownerId } = await seed();
  const actor = { actorUserId: ownerId, orgId };
  const domain = await createDomain({ ...actor, name: "Mail.Example.com" });
  expect(domain.name).toBe("mail.example.com");
  expect(domain.dkimKeys.map((key) => key.status)).toEqual(["pending"]);
  await expect(createDomain({ ...actor, name: "mail.example.com" }))
    .rejects.toMatchObject({ code: "DOMAIN_EXISTS" });
  await expect(createDomain({ actorUserId: memberId, name: "other.example.com", orgId })).rejects.toThrow();

  // Nothing published yet: stays pending.
  const unpublished = await verifyDomain({
    ...actor,
    domainId: domain.id,
    resolveTxt: async () => {
      throw Object.assign(new Error("nx"), { code: "ENOTFOUND" });
    },
  });
  expect(unpublished.domain.status).toBe("pending");
  expect(unpublished.domain.verifiedAt).toBeNull();

  // Publishing the pending key activates it and verifies the domain.
  const [first] = await nonRetiredKeys(domain.id);
  const verified = await verifyDomain({ ...actor, domainId: domain.id, resolveTxt: resolverFor(domain, [first]) });
  expect(verified.domain.status).toBe("verified");
  expect(verified.domain.verifiedAt).toBeInstanceOf(Date);
  expect(verified.domain.dkimKeys.map((key) => [key.id, key.status, key.dnsStatus]))
    .toEqual([[first.id, "active", "matched"]]);

  // setup is idempotent while a current key exists.
  await setupDomainDkim({ ...actor, domainId: domain.id });
  expect(await nonRetiredKeys(domain.id)).toHaveLength(1);

  // Rotation adds one pending key and refuses a second rotation.
  await rotateDomainDkim({ ...actor, domainId: domain.id });
  await expect(rotateDomainDkim({ ...actor, domainId: domain.id }))
    .rejects.toMatchObject({ code: "ROTATION_PENDING" });
  await expect(finalizeDomainDkimRotation({ ...actor, domainId: domain.id }))
    .rejects.toMatchObject({ code: "ROTATION_NOT_READY" });
  const rotated = await nonRetiredKeys(domain.id);
  const next = rotated.find((key) => key.status === "pending")!;
  expect(rotated).toHaveLength(2);

  // Verification with only the old key keeps it active; the pending key stays pending.
  const keepOld = await verifyDomain({ ...actor, domainId: domain.id, resolveTxt: resolverFor(domain, [first]) });
  expect(keepOld.domain.status).toBe("verified");
  expect(keepOld.domain.dkimKeys.find((key) => key.id === next.id)!.status).toBe("pending");

  // Publishing the next key promotes it and moves the old one to retiring.
  const promoted = await verifyDomain({ ...actor, domainId: domain.id, resolveTxt: resolverFor(domain, [first, next]) });
  expect(new Map(promoted.domain.dkimKeys.map((key) => [key.id, key.status]))).toEqual(
    new Map([[first.id, "retiring"], [next.id, "active"]]),
  );
  expect(promoted.domain.verifiedAt!.getTime()).toBe(verified.domain.verifiedAt!.getTime());

  await finalizeDomainDkimRotation({ ...actor, domainId: domain.id });
  const [retired] = await local.db.select().from(domainDkimKeys).where(eq(domainDkimKeys.id, first.id));
  expect(retired.status).toBe("retired");
  expect(retired.encryptedPrivateKey).toBeNull();
  expect((await nonRetiredKeys(domain.id)).map((key) => key.status)).toEqual(["active"]);
  await expect(finalizeDomainDkimRotation({ ...actor, domainId: domain.id }))
    .rejects.toMatchObject({ code: "ROTATION_NOT_READY" });

  // Members cannot delete; owners can.
  await expect(deleteDomain({ actorUserId: memberId, domainId: domain.id, orgId })).rejects.toThrow();
  await deleteDomain({ ...actor, domainId: domain.id });
  expect(await local.db.select().from(domains).where(eq(domains.id, domain.id))).toEqual([]);
  await expect(deleteDomain({ ...actor, domainId: domain.id })).rejects.toMatchObject({ code: "DOMAIN_NOT_FOUND" });
});

test("verification that races a key-set change writes nothing", async () => {
  const { orgId, ownerId } = await seed();
  const actor = { actorUserId: ownerId, orgId };
  const domain = await createDomain({ ...actor, name: "race.example.com" });
  const [first] = await nonRetiredKeys(domain.id);
  const resolver = resolverFor(domain, [first]);
  // Simulate a concurrent key change between the DNS lookup and the write.
  const racing = async (hostname: string) => {
    await local.db.update(domainDkimKeys).set({ dnsStatus: "error" }).where(eq(domainDkimKeys.id, first.id));
    if (hostname.includes("_domainkey")) {
      await local.db.delete(domainDkimKeys).where(eq(domainDkimKeys.id, first.id));
    }
    return resolver(hostname);
  };
  await expect(verifyDomain({ ...actor, domainId: domain.id, resolveTxt: racing }))
    .rejects.toMatchObject({ code: "DOMAIN_NOT_FOUND" });
  const [row] = await local.db.select().from(domains).where(eq(domains.id, domain.id));
  expect(row.status).toBe("pending");
  expect(row.lastCheckedAt).toBeNull();
});

test("domain and DKIM operations enforce membership and permissions before validation or ID lookup", async () => {
  const { AuthorizationError } = await import("../src/lib/authorization");
  const { getDomain } = await import("../src/lib/domains");
  const { memberId, orgId } = await seed();
  const outsiderId = crypto.randomUUID();
  const missingDomainId = crypto.randomUUID();

  // createDomain checks role/membership before domain validation.
  await expect(
    createDomain({ actorUserId: memberId, name: "not a domain!!", orgId }),
  ).rejects.toBeInstanceOf(AuthorizationError);
  await expect(
    createDomain({ actorUserId: outsiderId, name: "not a domain!!", orgId }),
  ).rejects.toMatchObject({ code: "MEMBERSHIP_REQUIRED" });

  // getDomain / verifyDomain / deleteDomain / DKIM check role/membership before ID lookup.
  await expect(
    getDomain({ actorUserId: outsiderId, domainId: missingDomainId, orgId }),
  ).rejects.toMatchObject({ code: "MEMBERSHIP_REQUIRED" });
  await expect(
    verifyDomain({ actorUserId: memberId, domainId: missingDomainId, orgId }),
  ).rejects.toBeInstanceOf(AuthorizationError);
  await expect(
    deleteDomain({ actorUserId: memberId, domainId: missingDomainId, orgId }),
  ).rejects.toBeInstanceOf(AuthorizationError);
  await expect(
    deleteDomain({ actorUserId: outsiderId, domainId: missingDomainId, orgId }),
  ).rejects.toMatchObject({ code: "MEMBERSHIP_REQUIRED" });
  await expect(
    setupDomainDkim({ actorUserId: memberId, domainId: missingDomainId, orgId }),
  ).rejects.toBeInstanceOf(AuthorizationError);
  await expect(
    rotateDomainDkim({ actorUserId: outsiderId, domainId: missingDomainId, orgId }),
  ).rejects.toMatchObject({ code: "MEMBERSHIP_REQUIRED" });
  await expect(
    finalizeDomainDkimRotation({ actorUserId: memberId, domainId: missingDomainId, orgId }),
  ).rejects.toBeInstanceOf(AuthorizationError);

  // Authorized callers with non-UUID domain IDs get DOMAIN_NOT_FOUND cleanly.
  const { ownerId } = await seed();
  const [ownerOrg] = await local.db
    .select({ orgId: orgMembers.orgId })
    .from(orgMembers)
    .where(eq(orgMembers.userId, ownerId));
  await expect(
    getDomain({ actorUserId: ownerId, domainId: "not-a-uuid", orgId: ownerOrg!.orgId }),
  ).rejects.toMatchObject({ code: "DOMAIN_NOT_FOUND" });
  await expect(
    deleteDomain({ actorUserId: ownerId, domainId: "not-a-uuid", orgId: ownerOrg!.orgId }),
  ).rejects.toMatchObject({ code: "DOMAIN_NOT_FOUND" });
  await expect(
    rotateDomainDkim({ actorUserId: ownerId, domainId: "not-a-uuid", orgId: ownerOrg!.orgId }),
  ).rejects.toMatchObject({ code: "DOMAIN_NOT_FOUND" });
});

test("setupDomainDkim and rotateDomainDkim honor caller-supplied now timestamps and listDomains returns batched keys", async () => {
  const { listDomains } = await import("../src/lib/domains");
  const { orgId, ownerId } = await seed();
  const actor = { actorUserId: ownerId, orgId };
  const domain = await createDomain({ ...actor, name: "timestamps.example.com" });
  const [first] = await nonRetiredKeys(domain.id);
  await verifyDomain({ ...actor, domainId: domain.id, resolveTxt: resolverFor(domain, [first]) });

  const rotatedAt = new Date("2026-09-15T12:34:56.000Z");
  await rotateDomainDkim({ ...actor, domainId: domain.id, now: rotatedAt });
  const listed = await listDomains(actor);
  expect(listed).toHaveLength(1);
  const pendingKey = listed[0]!.dkimKeys.find((key) => key.status === "pending");
  expect(pendingKey).toBeDefined();
  expect(pendingKey!.createdAt.getTime()).toBe(rotatedAt.getTime());
  expect(pendingKey!.updatedAt.getTime()).toBe(rotatedAt.getTime());
});

test("configuredSpfRecord rejects control characters and oversized SPF records", () => {
  const priorSpf = process.env.PAPERBOY_SPF_RECORD;
  try {
    process.env.PAPERBOY_SPF_RECORD = "   ";
    expect(configuredSpfRecord()).toContain("v=spf1");

    process.env.PAPERBOY_SPF_RECORD = "  v=spf1 include:_spf.example.com ~all  ";
    expect(configuredSpfRecord()).toBe("v=spf1 include:_spf.example.com ~all");

    for (const bad of [
      "v=spf1 include:a\r\nevil",
      "v=spf1\tinclude:a ~all",
      "v=spf1 include:a\u0000 ~all",
      `v=spf1 ${"a".repeat(2050)}`,
    ]) {
      process.env.PAPERBOY_SPF_RECORD = bad;
      expect(() => configuredSpfRecord()).toThrow("DNS_CONFIGURATION_INVALID");
    }
  } finally {
    if (priorSpf === undefined) delete process.env.PAPERBOY_SPF_RECORD;
    else process.env.PAPERBOY_SPF_RECORD = priorSpf;
  }
});

test("verifyDomain guards against concurrent actor demotion and finalizeDomainDkimRotation commits in one atomic batch", async () => {
  const { AuthorizationError } = await import("../src/lib/authorization");
  const { orgId, ownerId } = await seed();
  const adminId = crypto.randomUUID();
  await local.db.insert(users).values({ email: `${adminId}@example.com`, id: adminId, name: "Admin" });
  await local.db.insert(orgMembers).values({ orgId, role: "admin", userId: adminId });
  const domain = await createDomain({ actorUserId: ownerId, name: "toctou.example.com", orgId });
  const [first] = await nonRetiredKeys(domain.id);
  const resolver = resolverFor(domain, [first]);

  // Demote admin during DNS resolution: verifyDomain must fail closed and leave domain/DKIM untouched.
  let demoted = false;
  await expect(
    verifyDomain({
      actorUserId: adminId,
      domainId: domain.id,
      orgId,
      resolveTxt: async (hostname) => {
        if (!demoted) {
          demoted = true;
          await local.db
            .update(orgMembers)
            .set({ role: "member" })
            .where(and(eq(orgMembers.orgId, orgId), eq(orgMembers.userId, adminId)));
        }
        return resolver(hostname);
      },
    }),
  ).rejects.toBeInstanceOf(AuthorizationError);
  const [stillPending] = await local.db.select().from(domains).where(eq(domains.id, domain.id));
  expect(stillPending?.status).toBe("pending");
  expect(stillPending?.verifiedAt).toBeNull();
  const [stillPendingKey] = await nonRetiredKeys(domain.id);
  expect(stillPendingKey?.status).toBe("pending");

  // Complete verification & rotation setup as owner, then verify finalizeDomainDkimRotation runs in 1 D1 batch.
  await verifyDomain({ actorUserId: ownerId, domainId: domain.id, orgId, resolveTxt: resolver });
  await rotateDomainDkim({ actorUserId: ownerId, domainId: domain.id, orgId });
  const rotated = await nonRetiredKeys(domain.id);
  const next = rotated.find((key) => key.status === "pending")!;
  await verifyDomain({
    actorUserId: ownerId,
    domainId: domain.id,
    orgId,
    resolveTxt: resolverFor(domain, [first, next]),
  });

  // Demoted member cannot finalize rotation.
  await expect(
    finalizeDomainDkimRotation({ actorUserId: adminId, domainId: domain.id, orgId }),
  ).rejects.toBeInstanceOf(AuthorizationError);
  expect((await nonRetiredKeys(domain.id)).some((key) => key.status === "retiring")).toBe(true);

  let batchCalls = 0;
  let standaloneStatements = 0;
  let insideBatch = false;
  const originalBatch = local.db.batch.bind(local.db);
  const originalQuery = local.sqlite.query.bind(local.sqlite);
  (local.db as unknown as { batch: typeof local.db.batch }).batch = (async (
    statements: Parameters<typeof local.db.batch>[0],
  ) => {
    batchCalls += 1;
    insideBatch = true;
    try {
      return await originalBatch(statements);
    } finally {
      insideBatch = false;
    }
  }) as unknown as typeof local.db.batch;
  local.sqlite.query = ((...args: Parameters<typeof local.sqlite.query>) => {
    if (!insideBatch) standaloneStatements += 1;
    return originalQuery(...args);
  }) as typeof local.sqlite.query;
  try {
    await finalizeDomainDkimRotation({ actorUserId: ownerId, domainId: domain.id, orgId });
    expect(batchCalls).toBe(1);
    expect(standaloneStatements).toBe(0);
  } finally {
    (local.db as unknown as { batch: typeof local.db.batch }).batch = originalBatch;
    local.sqlite.query = originalQuery;
  }
});

test("createDomain fails closed and writes no domain or DKIM key if actor is demoted during RSA keygen", async () => {
  const { AuthorizationError } = await import("../src/lib/authorization");
  const { orgId } = await seed();
  const adminId = crypto.randomUUID();
  await local.db.insert(users).values({ email: `${adminId}@example.com`, id: adminId, name: "Admin" });
  await local.db.insert(orgMembers).values({ orgId, role: "admin", userId: adminId });

  const race = interleaveBeforeNextBatch(local, async () => {
    await local.db
      .update(orgMembers)
      .set({ role: "member" })
      .where(and(eq(orgMembers.orgId, orgId), eq(orgMembers.userId, adminId)));
  });
  try {
    await expect(
      createDomain({ actorUserId: adminId, name: "raced-create.example.com", orgId }),
    ).rejects.toBeInstanceOf(AuthorizationError);
    expect(race.fired()).toBe(true);
  } finally {
    race.restore();
  }

  expect(await local.db.select().from(domains).where(eq(domains.orgId, orgId))).toHaveLength(0);
  expect(await local.db.select().from(domainDkimKeys)).toHaveLength(0);
});

test("dkimKeysByDomainIds deduplicates and chunks >500 domain IDs", async () => {
  const { orgId, ownerId } = await seed();
  const first = await createDomain({ actorUserId: ownerId, name: "chunk-first.example.com", orgId });
  const last = await createDomain({ actorUserId: ownerId, name: "chunk-last.example.com", orgId });
  const fillerIds = Array.from({ length: 505 }, () => crypto.randomUUID());

  const byDomain = await dkimKeysByDomainIds([
    first.id,
    first.id,
    ...fillerIds,
    last.id,
    last.id,
  ]);
  expect(byDomain.size).toBe(2);
  expect(byDomain.get(first.id)).toHaveLength(1);
  expect(byDomain.get(last.id)).toHaveLength(1);
});
