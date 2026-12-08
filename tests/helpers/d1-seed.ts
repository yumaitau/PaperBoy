import type { Database } from "../../src/db/index";
import {
  domainDkimKeys,
  domains,
  orgMembers,
  orgs,
  users,
} from "../../src/db/schema";

/** Shared seed helpers for the D1 (local SQLite) integration tests. */

export async function seedOrg(
  db: Database,
  name = "Test org",
  orgId = crypto.randomUUID(),
) {
  await db.insert(orgs).values({ id: orgId, name });
  return orgId;
}

export async function seedMember(
  db: Database,
  orgIds: string[],
  userId = `user-${crypto.randomUUID()}`,
  role: "admin" | "owner" = "admin",
) {
  await db.insert(users).values({
    email: `${crypto.randomUUID()}@example.com`,
    id: userId,
    name: "Operator",
    timezone: "Australia/Sydney",
  });
  for (const orgId of orgIds) {
    await db.insert(orgMembers).values({ orgId, role, userId });
  }
  return userId;
}

/** A verified domain with an active DKIM key: the live inbound/sending requirement. */
export async function seedVerifiedDomain(
  db: Database,
  orgId: string,
  name: string,
) {
  const domainId = crypto.randomUUID();
  await db
    .insert(domains)
    .values({ id: domainId, name, orgId, status: "verified" });
  await db.insert(domainDkimKeys).values({
    domainId,
    encryptedPrivateKey: "integration-only",
    publicKey: "integration-only",
    selector: "test",
    status: "active",
  });
  return domainId;
}

/**
 * Live-environment authorization requires a configured outbound provider. The
 * org default is SMTP, which reads the operator-wide SMTP_URL.
 */
export function withLiveSmtpProvider(): () => void {
  const previous = process.env.SMTP_URL;
  process.env.SMTP_URL = "smtp://localhost:2525";
  return () => {
    if (previous === undefined) delete process.env.SMTP_URL;
    else process.env.SMTP_URL = previous;
  };
}

export type ReceivedHook = { body: string; headers: Headers; path: string };

/** Minimal loopback webhook receiver. */
export function startHookServer(statuses: number[] = []) {
  const received: ReceivedHook[] = [];
  const server = Bun.serve({
    async fetch(request) {
      received.push({
        body: await request.text(),
        headers: request.headers,
        path: new URL(request.url).pathname,
      });
      return new Response(null, { status: statuses.shift() ?? 204 });
    },
    hostname: "127.0.0.1",
    port: 0,
  });
  return {
    baseUrl: `http://127.0.0.1:${server.port}`,
    received,
    stop: () => server.stop(true),
  };
}
