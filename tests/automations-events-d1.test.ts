import "./support/d1-test-env";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { and, eq } from "drizzle-orm";
import type { LocalDatabase } from "../src/db/local";
import {
  automationRuns,
  automations,
  customEventOccurrences,
  customEvents,
  messageAttachments,
  messages,
  orgMembers,
  receivedEmailAttachments,
  receivedEmails,
} from "../src/db/schema";
import { AuthorizationError } from "../src/lib/authorization";
import {
  createAutomation,
  deleteAutomation,
  duplicateAutomation,
  getAutomation,
  getAutomationRun,
  listAutomationRuns,
  listAutomations,
  stopAutomation,
  updateAutomation,
} from "../src/lib/automations";
import {
  createEvent,
  deleteEvent,
  getEvent,
  listEventOccurrences,
  sendCustomEvent,
  updateEvent,
} from "../src/lib/custom-events";
import {
  handleListReceivedEmailAttachmentsRequest,
} from "../src/lib/inbound-http";
import { messageApiServices } from "../src/lib/message-api-services";
import { handleListMessageAttachmentsRequest } from "../src/lib/message-http";
import { verifyShareToken } from "../src/lib/share-links";
import {
  installD1TestDatabase,
  interleaveBeforeNextBatch,
  rejection,
  seedOrgUsers,
} from "./d1-test-helpers";

const organizations = await import("../src/lib/organizations");

let local: LocalDatabase;
const previousShareKey = process.env.PAPERBOY_SHARE_SIGNING_KEY;

beforeEach(() => {
  local = installD1TestDatabase();
  process.env.PAPERBOY_SHARE_SIGNING_KEY = Buffer.alloc(32, 11).toString("base64");
});

afterEach(() => {
  if (previousShareKey === undefined) delete process.env.PAPERBOY_SHARE_SIGNING_KEY;
  else process.env.PAPERBOY_SHARE_SIGNING_KEY = previousShareKey;
  local.close();
});

test("custom events trigger enabled automations atomically on D1 with tenant isolation", async () => {
  const orgId = crypto.randomUUID();
  const otherOrgId = crypto.randomUUID();
  const adminId = crypto.randomUUID();
  const otherAdminId = crypto.randomUUID();
  await seedOrgUsers(local, {
    members: [
      { orgId, role: "admin", userId: adminId },
      { orgId: otherOrgId, role: "admin", userId: otherAdminId },
    ],
    orgs: [orgId, otherOrgId],
  });

  const event = await createEvent({
    actorUserId: adminId,
    orgId,
    payload: {
      name: "User.SignedUp",
      schema: { plan: "string", toString: "string" },
    },
  });
  expect((await getEvent({ actorUserId: adminId, identifier: "user.signedup", orgId })).id).toBe(event.id);

  const enabled = await createAutomation({
    actorUserId: adminId,
    orgId,
    payload: {
      name: "Welcome Flow",
      status: "enabled",
      steps: [{ event: "user.signedup", type: "trigger" }],
    },
  });
  const disabled = await createAutomation({
    actorUserId: adminId,
    orgId,
    payload: {
      name: "Draft Flow",
      status: "disabled",
      steps: [{ event: "User.SignedUp", type: "trigger" }],
    },
  });
  const otherOrgFlow = await createAutomation({
    actorUserId: otherAdminId,
    orgId: otherOrgId,
    payload: {
      name: "Other Tenant Flow",
      status: "enabled",
      steps: [{ event: "User.SignedUp", type: "trigger" }],
    },
  });

  expect((await getAutomation({ actorUserId: adminId, automationId: enabled.id, orgId })).name).toBe("Welcome Flow");
  expect(await listAutomations({ actorUserId: adminId, orgId, status: "enabled" })).toHaveLength(1);

  // Omitting prototype-named schema property `toString` succeeds instead of reading Object.prototype.toString.
  const occurrence = await sendCustomEvent({
    actorUserId: adminId,
    now: new Date("2026-10-05T08:00:00.000Z"),
    orgId,
    payload: {
      email: "reader@example.net",
      event: "user.signedup",
      payload: { plan: "pro" },
    },
  });
  expect(occurrence.eventId).toBe(event.id);
  expect(occurrence.name).toBe("User.SignedUp");

  // Only the enabled automation in this org ran.
  const enabledRuns = await listAutomationRuns({
    actorUserId: adminId,
    automationId: enabled.id,
    orgId,
  });
  expect(enabledRuns).toHaveLength(1);
  expect(enabledRuns[0].occurrenceId).toBe(occurrence.id);
  expect(
    (
      await getAutomationRun({
        actorUserId: adminId,
        automationId: enabled.id,
        orgId,
        runId: enabledRuns[0].id,
      })
    ).status,
  ).toBe("completed");
  expect(
    await listAutomationRuns({ actorUserId: adminId, automationId: disabled.id, orgId }),
  ).toHaveLength(0);
  expect(
    await listAutomationRuns({ actorUserId: otherAdminId, automationId: otherOrgFlow.id, orgId: otherOrgId }),
  ).toHaveLength(0);

  // Runs come newest first in pages, and never the first page again by mistake.
  const { db: rows } = local;
  await rows.insert(automationRuns).values(
    [1, 2, 3, 3].map((minute) => ({
      automationId: enabled.id,
      createdAt: new Date(Date.UTC(2026, 0, 1, 0, minute)),
      orgId,
    })),
  );
  const page = (query: { after?: string; limit?: number }) =>
    listAutomationRuns({ actorUserId: adminId, automationId: enabled.id, orgId, ...query });
  const everything = (await page({})).map((run) => run.id);
  expect(everything).toHaveLength(5);
  const paged: string[] = [];
  for (let runs = await page({ limit: 2 }); ; runs = await page({ after: paged.at(-1), limit: 2 })) {
    paged.push(...runs.map((run) => run.id));
    if (runs.length < 2) break;
  }
  expect(paged).toEqual(everything);
  for (const query of [{ after: crypto.randomUUID() }, { after: "nope" }, { limit: 0 }, { limit: 101 }, { limit: Number.NaN }]) {
    await expect(page(query)).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
  }

  // Duplicate creates a disabled copy, stop disables active flow, and cross-org access fails.
  const copy = await duplicateAutomation({ actorUserId: adminId, automationId: enabled.id, orgId });
  expect(copy.status).toBe("disabled");
  expect(copy.name).toBe("Copy of Welcome Flow");

  const stopped = await stopAutomation({ actorUserId: adminId, automationId: enabled.id, orgId });
  expect(stopped.status).toBe("disabled");
  await updateAutomation({
    actorUserId: adminId,
    automationId: copy.id,
    orgId,
    payload: { name: "Renamed Flow" },
  });
  await deleteAutomation({ actorUserId: adminId, automationId: copy.id, orgId });
  await expect(
    getAutomation({ actorUserId: otherAdminId, automationId: enabled.id, orgId: otherOrgId }),
  ).rejects.toMatchObject({ code: "AUTOMATION_NOT_FOUND" });

  // Event occurrences and update/delete complete cleanly.
  expect(await listEventOccurrences({ actorUserId: adminId, orgId })).toHaveLength(1);
  const updatedEvent = await updateEvent({
    actorUserId: adminId,
    identifier: event.id,
    orgId,
    payload: { name: "User.Onboarded" },
  });
  expect(updatedEvent.name).toBe("User.Onboarded");
  await expect(
    deleteEvent({ actorUserId: otherAdminId, identifier: event.id, orgId: otherOrgId }),
  ).rejects.toMatchObject({ code: "EVENT_NOT_FOUND" });
  await expect(
    getEvent({ actorUserId: adminId, identifier: "   ", orgId }),
  ).rejects.toMatchObject({ code: "EVENT_NOT_FOUND" });
  await deleteEvent({ actorUserId: adminId, identifier: event.id, orgId });
  await expect(
    deleteEvent({ actorUserId: adminId, identifier: event.id, orgId }),
  ).rejects.toMatchObject({ code: "EVENT_NOT_FOUND" });
});

test("organization invite, rename, and remove enforce authorization before validation or target lookup", async () => {
  const orgId = crypto.randomUUID();
  const secondOrgId = crypto.randomUUID();
  const memberId = crypto.randomUUID();
  const adminId = crypto.randomUUID();
  const outsiderId = crypto.randomUUID();
  await seedOrgUsers(local, {
    members: [
      { orgId, role: "admin", userId: adminId },
      { orgId: secondOrgId, role: "owner", userId: adminId },
      { orgId, role: "member", userId: memberId },
    ],
    orgs: [orgId, secondOrgId],
  });

  // Member/outsider fail auth before email/role/name validation.
  expect(
    await rejection(
      organizations.inviteOrganizationMember({
        actorUserId: memberId,
        email: "not-an-email",
        orgId,
        role: "owner",
      }),
    ),
  ).toBeInstanceOf(AuthorizationError);
  await expect(
    organizations.inviteOrganizationMember({
      actorUserId: outsiderId,
      email: "not-an-email",
      orgId,
      role: "owner",
    }),
  ).rejects.toMatchObject({ code: "MEMBERSHIP_REQUIRED" });

  expect(
    await rejection(
      organizations.renameOrganization({ actorUserId: memberId, name: "", orgId }),
    ),
  ).toBeInstanceOf(AuthorizationError);
  await expect(
    organizations.renameOrganization({ actorUserId: outsiderId, name: "", orgId }),
  ).rejects.toMatchObject({ code: "MEMBERSHIP_REQUIRED" });

  // Admin cannot probe membership IDs via removeOrganizationMember when orgId is scoped.
  expect(
    await rejection(
      organizations.removeOrganizationMember({
        actorUserId: adminId,
        membershipId: crypto.randomUUID(),
        orgId,
      }),
    ),
  ).toBeInstanceOf(AuthorizationError);

  // Leading/trailing control characters are rejected on organization names.
  expect(organizations.normalizeOrganizationName("\nWorkspace\r\n")).toBeNull();

  // sendCustomEvent checks authorization before validating an invalid payload.
  expect(
    await rejection(
      sendCustomEvent({
        actorUserId: memberId,
        orgId,
        payload: { event: "" },
      }),
    ),
  ).toBeInstanceOf(AuthorizationError);
  await expect(
    sendCustomEvent({
      actorUserId: outsiderId,
      orgId,
      payload: { event: "" },
    }),
  ).rejects.toMatchObject({ code: "MEMBERSHIP_REQUIRED" });

  // getActiveOrganizationContext resolves a provisioned user in a single query,
  // and switchActiveOrganization enforces membership atomically.
  await organizations.ensureDefaultOrganization({ id: adminId, name: "Admin" });
  await organizations.switchActiveOrganization({ orgId: secondOrgId, userId: adminId });
  await expect(
    organizations.switchActiveOrganization({ orgId: secondOrgId, userId: outsiderId }),
  ).rejects.toMatchObject({ code: "MEMBERSHIP_REQUIRED" });

  let selectCount = 0;
  const originalSelect = local.db.select.bind(local.db);
  (local.db as { select: unknown }).select = (...args: Parameters<typeof originalSelect>) => {
    selectCount += 1;
    return originalSelect(...args);
  };
  try {
    const context = await organizations.getActiveOrganizationContext(adminId);
    expect(context.id).toBe(secondOrgId);
    expect(context.role).toBe("owner");
    expect(selectCount).toBe(1);
  } finally {
    (local.db as { select: unknown }).select = originalSelect;
  }

  // Malformed custom-event identifiers (control chars or >120 chars) fail cleanly before SQL lookup.
  await expect(
    getEvent({ actorUserId: adminId, identifier: "bad\u0000name", orgId }),
  ).rejects.toMatchObject({ code: "EVENT_NOT_FOUND" });
  await expect(
    deleteEvent({ actorUserId: adminId, identifier: "a".repeat(121), orgId }),
  ).rejects.toMatchObject({ code: "EVENT_NOT_FOUND" });
});

test("outbound and received attachment listings sign URLs in constant D1 queries without N+1 lookups", async () => {
  const orgId = crypto.randomUUID();
  const adminId = crypto.randomUUID();
  await seedOrgUsers(local, {
    members: [{ orgId, role: "admin", userId: adminId }],
    orgs: [orgId],
  });

  const now = new Date("2026-10-05T09:00:00.000Z");
  const messageId = crypto.randomUUID();
  const receivedEmailId = crypto.randomUUID();
  const attachmentIds = [
    crypto.randomUUID(),
    crypto.randomUUID(),
    crypto.randomUUID(),
  ];
  await local.db.insert(messages).values({
    createdAt: now,
    deliveryMode: "test-sink",
    environment: "test",
    from: "news@example.com",
    id: messageId,
    nextAttemptAt: now,
    orgId,
    outboundProvider: "test-sink",
    sentAt: now,
    status: "sent",
    subject: "With attachments",
    textBody: "Hi",
    to: ["reader@example.net"],
    updatedAt: now,
  });
  await local.db.insert(messageAttachments).values(
    attachmentIds.map((id, position) => ({
      byteSize: 4 + position,
      contentSha256: String(position).repeat(64),
      contentType: "text/plain",
      createdAt: now,
      filename: `file-${position}.txt`,
      id,
      messageId,
      position,
      storageKey: `k-${position}`,
    })),
  );

  await local.db.insert(receivedEmails).values({
    bcc: [],
    cc: [],
    contentSha256: "f".repeat(64),
    createdAt: now,
    environment: "test",
    from: "sender@example.com",
    id: receivedEmailId,
    orgId,
    subject: "Inbound attachments",
    textBody: "Hi",
    to: ["inbox@example.net"],
    updatedAt: now,
  });
  await local.db.insert(receivedEmailAttachments).values(
    attachmentIds.map((id, position) => ({
      byteSize: 4 + position,
      contentSha256: String(position).repeat(64),
      contentType: "text/plain",
      createdAt: now,
      filename: `rx-${position}.txt`,
      id,
      position,
      receivedEmailId,
      storageKey: `rx-${position}`,
    })),
  );

  let selectCount = 0;
  const originalSelect = local.db.select.bind(local.db);
  (local.db as { select: unknown }).select = (...args: Parameters<typeof originalSelect>) => {
    selectCount += 1;
    return originalSelect(...args);
  };

  try {
    const principal = {
      actorUserId: adminId,
      apiKeyId: crypto.randomUUID(),
      environment: "test" as const,
      orgId,
      scopes: ["messages.read" as const],
    };

    const outboundResponse = await handleListMessageAttachmentsRequest(
      new Request(`https://paperboy.test/api/v1/emails/${messageId}/attachments`),
      messageId,
      {
        authenticate: async () => principal,
        services: messageApiServices,
      },
    );
    expect(outboundResponse.status).toBe(200);
    // Only membership + message check + attachment list (3 queries total, not 3 + 3*N).
    expect(selectCount).toBe(3);

    const outboundBody = (await outboundResponse.json()) as {
      data: Array<{ download_url: string; filename: string; id: string }>;
    };
    expect(outboundBody.data.map((item) => item.filename)).toEqual([
      "file-0.txt",
      "file-1.txt",
      "file-2.txt",
    ]);
    for (const item of outboundBody.data) {
      const token = new URL(item.download_url).searchParams.get("token") ?? "";
      expect(verifyShareToken({ token })).toMatchObject({
        attachmentId: item.id,
        messageId,
      });
    }

    selectCount = 0;
    const inboundResponse = await handleListReceivedEmailAttachmentsRequest(
      new Request(`https://paperboy.test/api/v1/received-emails/${receivedEmailId}/attachments`),
      receivedEmailId,
      { authenticate: async () => principal },
    );
    expect(inboundResponse.status).toBe(200);
    // Only membership + received-email check + attachment list (3 queries total, not 3 + N).
    expect(selectCount).toBe(3);

    const inboundBody = (await inboundResponse.json()) as {
      data: Array<{ download_url: string; filename: string; id: string }>;
    };
    expect(inboundBody.data.map((item) => item.filename)).toEqual([
      "rx-0.txt",
      "rx-1.txt",
      "rx-2.txt",
    ]);
    for (const item of inboundBody.data) {
      const token = new URL(item.download_url).searchParams.get("token") ?? "";
      expect(verifyShareToken({ token })).toMatchObject({
        attachmentId: item.id,
        receivedEmailId,
      });
    }
  } finally {
    (local.db as { select: unknown }).select = originalSelect;
  }
});

test("automation and custom-event mutations commit in a single D1 batch and enforce authorization", async () => {
  const orgId = crypto.randomUUID();
  const adminId = crypto.randomUUID();
  const memberId = crypto.randomUUID();
  await seedOrgUsers(local, {
    members: [
      { orgId, role: "admin", userId: adminId },
      { orgId, role: "member", userId: memberId },
    ],
    orgs: [orgId],
  });

  const event = await createEvent({
    actorUserId: adminId,
    orgId,
    payload: { name: "Order.Placed" },
  });
  const automation = await createAutomation({
    actorUserId: adminId,
    orgId,
    payload: {
      name: "Order Flow",
      status: "enabled",
      steps: [{ event: "Order.Placed", type: "trigger" }],
    },
  });

  // Member mutations fail with FORBIDDEN without modifying rows.
  await expect(
    updateEvent({ actorUserId: memberId, identifier: event.id, orgId, payload: { name: "Bad" } }),
  ).rejects.toBeInstanceOf(AuthorizationError);
  await expect(
    deleteEvent({ actorUserId: memberId, identifier: event.id, orgId }),
  ).rejects.toBeInstanceOf(AuthorizationError);
  await expect(
    updateAutomation({ actorUserId: memberId, automationId: automation.id, orgId, payload: { name: "Bad" } }),
  ).rejects.toBeInstanceOf(AuthorizationError);
  await expect(
    stopAutomation({ actorUserId: memberId, automationId: automation.id, orgId }),
  ).rejects.toBeInstanceOf(AuthorizationError);
  await expect(
    deleteAutomation({ actorUserId: memberId, automationId: automation.id, orgId }),
  ).rejects.toBeInstanceOf(AuthorizationError);
  expect((await getEvent({ actorUserId: adminId, identifier: event.id, orgId })).name).toBe("Order.Placed");
  expect((await getAutomation({ actorUserId: adminId, automationId: automation.id, orgId })).status).toBe("enabled");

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
  const reset = () => {
    batchCalls = 0;
    standaloneStatements = 0;
  };
  try {
    reset();
    const renamedEvent = await updateEvent({
      actorUserId: adminId,
      identifier: "order.placed",
      orgId,
      payload: { name: "Order.Paid" },
    });
    expect(renamedEvent.name).toBe("Order.Paid");
    expect(batchCalls).toBe(1);
    expect(standaloneStatements).toBe(0);

    reset();
    await deleteEvent({ actorUserId: adminId, identifier: "order.paid", orgId });
    expect(batchCalls).toBe(1);
    expect(standaloneStatements).toBe(0);

    reset();
    const renamedAuto = await updateAutomation({
      actorUserId: adminId,
      automationId: automation.id,
      orgId,
      payload: { name: "Updated Flow" },
    });
    expect(renamedAuto.name).toBe("Updated Flow");
    expect(batchCalls).toBe(1);
    expect(standaloneStatements).toBe(0);

    reset();
    const stopped = await stopAutomation({
      actorUserId: adminId,
      automationId: automation.id,
      orgId,
    });
    expect(stopped.status).toBe("disabled");
    expect(batchCalls).toBe(1);
    expect(standaloneStatements).toBe(0);

    reset();
    await deleteAutomation({
      actorUserId: adminId,
      automationId: automation.id,
      orgId,
    });
    expect(batchCalls).toBe(1);
    expect(standaloneStatements).toBe(0);

    reset();
    const singleBatchEvent = await createEvent({
      actorUserId: adminId,
      orgId,
      payload: { name: "Single.Batch" },
    });
    expect(singleBatchEvent.name).toBe("Single.Batch");
    expect(batchCalls).toBe(1);
    expect(standaloneStatements).toBe(0);

    reset();
    const singleBatchAuto = await createAutomation({
      actorUserId: adminId,
      orgId,
      payload: {
        name: `${"a".repeat(110)} trailing`,
        status: "enabled",
        steps: [{ event: "Single.Batch", type: "trigger" }],
      },
    });
    expect(batchCalls).toBe(1);
    expect(standaloneStatements).toBe(0);

    // duplicateAutomation trims trailing spaces after 120-char truncation.
    const dup = await duplicateAutomation({
      actorUserId: adminId,
      automationId: singleBatchAuto.id,
      orgId,
    });
    expect(dup.name.endsWith(" ")).toBe(false);
    expect(dup.name.length).toBeLessThanOrEqual(120);
  } finally {
    (local.db as unknown as { batch: typeof local.db.batch }).batch = originalBatch;
    local.sqlite.query = originalQuery;
  }

  // Concurrent demotion prevents sendCustomEvent and duplicateAutomation writes.
  const [liveAuto] = await local.db
    .select({ id: automations.id })
    .from(automations)
    .where(and(eq(automations.orgId, orgId), eq(automations.status, "enabled")));
  const restoreAdmin = async () => {
    await local.db
      .update(orgMembers)
      .set({ role: "admin" })
      .where(and(eq(orgMembers.orgId, orgId), eq(orgMembers.userId, adminId)));
  };
  const demoteAdmin = async () => {
    await local.db
      .update(orgMembers)
      .set({ role: "member" })
      .where(and(eq(orgMembers.orgId, orgId), eq(orgMembers.userId, adminId)));
  };

  for (const run of [
    () => duplicateAutomation({ actorUserId: adminId, automationId: liveAuto!.id, orgId }),
    () =>
      sendCustomEvent({
        actorUserId: adminId,
        orgId,
        payload: { email: "reader@example.net", event: "Single.Batch" },
      }),
  ]) {
    await restoreAdmin();
    const race = interleaveBeforeNextBatch(local, demoteAdmin);
    try {
      await expect(run()).rejects.toBeInstanceOf(AuthorizationError);
      expect(race.fired()).toBe(true);
    } finally {
      race.restore();
    }
  }
  expect(await local.db.select().from(customEventOccurrences)).toHaveLength(0);
  expect(await local.db.select().from(automationRuns)).toHaveLength(0);

  // If the event definition is deleted concurrently before sendCustomEvent writes,
  // eventId degrades cleanly to null instead of tripping a FK constraint error.
  await restoreAdmin();
  const deleteEventRace = interleaveBeforeNextBatch(local, async () => {
    await local.db.delete(customEvents).where(eq(customEvents.orgId, orgId));
  });
  try {
    const occurrence = await sendCustomEvent({
      actorUserId: adminId,
      orgId,
      payload: { email: "reader@example.net", event: "Single.Batch" },
    });
    expect(deleteEventRace.fired()).toBe(true);
    expect(occurrence.eventId).toBeNull();
  } finally {
    deleteEventRace.restore();
  }
});

test("inbound reads batch membership in one D1 round trip and ignore spoofed Host headers when PAPERBOY_PUBLIC_URL is set", async () => {
  const { handleGetReceivedEmailRequest } = await import("../src/lib/inbound-http");
  const { receivedAttachmentDownloadUrl } = await import("../src/lib/message-sharing");
  const { messageApiServices } = await import("../src/lib/message-api-services");
  const { handleShareEmailRequest } = await import("../src/lib/message-http");
  const orgId = crypto.randomUUID();
  const memberId = crypto.randomUUID();
  const adminId = crypto.randomUUID();
  const outsiderId = crypto.randomUUID();
  await seedOrgUsers(local, {
    members: [
      { orgId, role: "member", userId: memberId },
      { orgId, role: "admin", userId: adminId },
    ],
    orgs: [orgId],
  });

  const receivedEmailId = crypto.randomUUID();
  const attachmentId = crypto.randomUUID();
  const messageId = crypto.randomUUID();
  await local.db.insert(receivedEmails).values({
    contentSha256: "b".repeat(64),
    environment: "test",
    from: "sender@example.net",
    id: receivedEmailId,
    orgId,
    subject: "Inbound batched read",
    textBody: "hello",
    to: ["reply@example.com"],
  });
  await local.db.insert(receivedEmailAttachments).values({
    byteSize: 4,
    contentSha256: "c".repeat(64),
    contentType: "text/plain",
    filename: "note.txt",
    id: attachmentId,
    position: 0,
    receivedEmailId,
    storageKey: `${orgId}/${receivedEmailId}/${attachmentId}.blob`,
  });
  await local.db.insert(messages).values({
    deliveryMode: "test-sink",
    environment: "test",
    from: "sender@example.com",
    id: messageId,
    orgId,
    outboundProvider: "test-sink",
    sentAt: new Date(),
    status: "sent",
    subject: "Share origin check",
    textBody: "Body",
    to: ["reader@example.net"],
  });

  const principal = {
    actorUserId: memberId,
    apiKeyId: crypto.randomUUID(),
    environment: "test" as const,
    orgId,
    scopes: null,
  };
  const outsiderPrincipal = {
    ...principal,
    actorUserId: outsiderId,
  };

  // Non-members get 403 even on malformed IDs; receivedAttachmentDownloadUrl enforces membership.
  const deniedInvalidId = await handleGetReceivedEmailRequest(
    new Request("https://evil.example/api/v1/received-emails/not-a-uuid"),
    "not-a-uuid",
    { authenticate: async () => outsiderPrincipal },
  );
  expect(deniedInvalidId.status).toBe(403);
  await expect(
    receivedAttachmentDownloadUrl({
      actorUserId: outsiderId,
      attachmentId,
      baseUrl: "https://configured.example",
      environment: "test",
      orgId,
      receivedEmailId,
    }),
  ).rejects.toMatchObject({ code: "MEMBERSHIP_REQUIRED" });

  // Single D1 batch call for handleListReceivedEmailAttachmentsRequest + configured origin wins over spoofed Host.
  const prevShareKey = process.env.PAPERBOY_SHARE_SIGNING_KEY;
  const prevPublicUrl = process.env.PAPERBOY_PUBLIC_URL;
  process.env.PAPERBOY_SHARE_SIGNING_KEY = Buffer.alloc(32, 9).toString("base64");
  process.env.PAPERBOY_PUBLIC_URL = "https://mail.configured.example";

  let batchCalls = 0;
  let standaloneSelects = 0;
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
    if (!insideBatch) standaloneSelects += 1;
    return originalQuery(...args);
  }) as typeof local.sqlite.query;

  try {
    const listRes = await handleListReceivedEmailAttachmentsRequest(
      new Request(`https://evil.example/api/v1/received-emails/${receivedEmailId}/attachments`),
      receivedEmailId,
      { authenticate: async () => principal },
    );
    expect(listRes.status).toBe(200);
    expect(batchCalls).toBe(1);
    expect(standaloneSelects).toBe(0);
    const listBody = (await listRes.json()) as { data: Array<{ download_url: string }> };
    expect(listBody.data[0]?.download_url.startsWith("https://mail.configured.example/api/v1/attachments/download?token=")).toBe(true);

    // Outbound share endpoint also uses PAPERBOY_PUBLIC_URL instead of spoofed Host.
    const shareRes = await handleShareEmailRequest(
      new Request(`https://evil.example/api/v1/emails/${messageId}/share`, {
        body: JSON.stringify({ expires_in: "1h" }),
        headers: { "Content-Type": "application/json" },
        method: "POST",
      }),
      messageId,
      {
        authenticate: async () => ({ ...principal, actorUserId: adminId }),
        services: messageApiServices,
      },
    );
    expect(shareRes.status).toBe(200);
    const shareBody = (await shareRes.json()) as { url: string };
    expect(shareBody.url.startsWith("https://mail.configured.example/share/")).toBe(true);
  } finally {
    (local.db as unknown as { batch: typeof local.db.batch }).batch = originalBatch;
    local.sqlite.query = originalQuery;
    if (prevShareKey === undefined) delete process.env.PAPERBOY_SHARE_SIGNING_KEY;
    else process.env.PAPERBOY_SHARE_SIGNING_KEY = prevShareKey;
    if (prevPublicUrl === undefined) delete process.env.PAPERBOY_PUBLIC_URL;
    else process.env.PAPERBOY_PUBLIC_URL = prevPublicUrl;
  }
});
