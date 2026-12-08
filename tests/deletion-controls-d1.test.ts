import { afterEach, beforeEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import type { LocalDatabase } from "../src/db/local";
import { broadcasts } from "../src/db/schema";
import { AuthorizationError } from "../src/lib/authorization";
import type { BroadcastStatus } from "../src/lib/broadcast-core";
import { deleteBroadcast } from "../src/lib/broadcasts";
import { createSegment, deleteSegment, listSegments } from "../src/lib/segments";
import { installD1TestDatabase, seedOrgUsers } from "./d1-test-helpers";

let local: LocalDatabase;

beforeEach(() => {
  local = installD1TestDatabase();
});
afterEach(() => local.close());

test("finished broadcasts and segments delete only with delete permissions", async () => {
  const orgId = crypto.randomUUID();
  const otherOrgId = crypto.randomUUID();
  const adminId = crypto.randomUUID();
  const agencyId = crypto.randomUUID();
  await seedOrgUsers(local, {
    members: [
      { orgId, role: "admin", userId: adminId },
      { orgId, role: "agency", userId: agencyId },
    ],
    orgs: [orgId, otherOrgId],
  });
  const statuses: BroadcastStatus[] = ["scheduled", "running", "paused", "completed", "cancelled"];
  const rows = await local.db
    .insert(broadcasts)
    .values(
      statuses.map((status) => ({
        createdByUserId: adminId,
        environment: "test" as const,
        from: "sender@example.com",
        name: `Broadcast ${status}`,
        orgId,
        scheduledFor: status === "scheduled" ? new Date(Date.now() + 86_400_000) : null,
        status,
        templateName: "Example",
        templateSubject: "Example",
        templateText: "Example",
      })),
    )
    .returning({ id: broadcasts.id, status: broadcasts.status });
  const byStatus = Object.fromEntries(rows.map((row) => [row.status, row.id])) as Record<
    BroadcastStatus,
    string
  >;
  const admin = { actorUserId: adminId, orgId };

  await expect(
    deleteBroadcast({ ...admin, actorUserId: agencyId, broadcastId: byStatus.completed }),
  ).rejects.toBeInstanceOf(AuthorizationError);
  for (const status of ["running", "paused"] as const) {
    await expect(deleteBroadcast({ ...admin, broadcastId: byStatus[status] })).rejects.toMatchObject({
      code: "INVALID_TRANSITION",
    });
  }
  await expect(
    deleteBroadcast({ ...admin, broadcastId: byStatus.completed, orgId: otherOrgId }),
  ).rejects.toThrow();
  for (const status of ["scheduled", "completed", "cancelled"] as const) {
    await deleteBroadcast({ ...admin, broadcastId: byStatus[status] });
  }
  await expect(deleteBroadcast({ ...admin, broadcastId: byStatus.completed })).rejects.toMatchObject({
    code: "BROADCAST_NOT_FOUND",
  });
  const remaining = await local.db
    .select({ status: broadcasts.status })
    .from(broadcasts)
    .where(eq(broadcasts.orgId, orgId));
  expect(remaining.map((row) => row.status).sort()).toEqual(["paused", "running"]);

  const segment = await createSegment({ ...admin, payload: { name: "Deletion segment" } });
  await expect(
    deleteSegment({ ...admin, actorUserId: agencyId, segmentId: segment.id }),
  ).rejects.toBeInstanceOf(AuthorizationError);
  await deleteSegment({ ...admin, segmentId: segment.id });
  expect(await listSegments(admin)).toEqual([]);
});
