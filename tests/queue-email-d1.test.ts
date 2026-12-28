import { afterEach, beforeEach, expect, test } from "bun:test";
import { and, asc, eq } from "drizzle-orm";
import type { LocalDatabase } from "../src/db/local";
import {
  apiKeys,
  domains,
  emailSuppressions,
  events,
  messageAttachments,
  messages,
  orgMembers,
  orgs,
  sendRateLimitWindows,
} from "../src/db/schema";
import { generateApiKey } from "../src/lib/api-key-crypto";
import type { AttachmentStore } from "../src/lib/attachment-storage";
import { AuthorizationError } from "../src/lib/authorization";
import { verifyClickTrackingSignature } from "../src/lib/click-tracking-core";
import { EmailError } from "../src/lib/email-core";
import { flushJobDispatches, waitUntilBackground } from "../src/lib/job-queue";
import { queueEmail, queueEmailBatch } from "../src/lib/messages";
import {
  installD1TestDatabase,
  interleaveBeforeNextBatch,
  rejection,
  seedOrgUsers,
} from "./d1-test-helpers";
import { seedVerifiedDomain } from "./helpers/d1-seed";

let local: LocalDatabase;
const previousKey = process.env.PAPERBOY_OPEN_TRACKING_SIGNING_KEY;
const previousUrl = process.env.PAPERBOY_PUBLIC_URL;
const previousAuthUrl = process.env.BETTER_AUTH_URL;
const previousSmtp = process.env.SMTP_URL;

beforeEach(() => {
  local = installD1TestDatabase();
  process.env.PAPERBOY_OPEN_TRACKING_SIGNING_KEY = Buffer.alloc(32, 11).toString("base64");
  process.env.PAPERBOY_PUBLIC_URL = "https://paperboy.example";
  process.env.SMTP_URL = "smtp://127.0.0.1:1025";
});

afterEach(() => {
  if (previousKey === undefined) delete process.env.PAPERBOY_OPEN_TRACKING_SIGNING_KEY;
  else process.env.PAPERBOY_OPEN_TRACKING_SIGNING_KEY = previousKey;
  if (previousUrl === undefined) delete process.env.PAPERBOY_PUBLIC_URL;
  else process.env.PAPERBOY_PUBLIC_URL = previousUrl;
  if (previousAuthUrl === undefined) delete process.env.BETTER_AUTH_URL;
  else process.env.BETTER_AUTH_URL = previousAuthUrl;
  if (previousSmtp === undefined) delete process.env.SMTP_URL;
  else process.env.SMTP_URL = previousSmtp;
  local.close();
});

async function seedPrincipal(environment: "live" | "test" = "live") {
  const orgId = crypto.randomUUID();
  const userId = crypto.randomUUID();
  const apiKeyId = crypto.randomUUID();
  const key = generateApiKey(environment);
  await seedOrgUsers(local, {
    members: [{ orgId, role: "admin", userId }],
    orgs: [orgId],
  });
  await local.db.insert(apiKeys).values({
    createdByUserId: userId,
    environment,
    id: apiKeyId,
    keyHash: key.keyHash,
    keyId: key.keyId,
    name: "Queue integration key",
    orgId,
  });
  return {
    orgId,
    principal: {
      actorUserId: userId,
      apiKeyId,
      environment,
      orgId,
      scopes: null,
    },
    userId,
  };
}

test("queueEmail honors custom clickTrackingSubdomain, open tracking, and excludes invitation emails", async () => {
  const { orgId, principal } = await seedPrincipal("live");
  const domainId = await seedVerifiedDomain(local.db, orgId, "news.example.net");
  await local.db
    .update(domains)
    .set({
      clickTrackingEnabled: true,
      clickTrackingSubdomain: "links.news.example.net",
    })
    .where(eq(domains.id, domainId));
  await local.db
    .update(orgs)
    .set({ openTrackingEnabled: true })
    .where(eq(orgs.id, orgId));

  const providerEnvironment = {
    SMTP_TLS_MODE: "disabled",
    SMTP_URL: "smtp://127.0.0.1:1025",
  };

  // 1. Custom tracking subdomain rewrites anchor hrefs onto https://links.news.example.net
  const branded = await queueEmail({
    payload: {
      from: "News <editor@news.example.net>",
      html: '<html><body><p><a href="https://reader.example/story?a=1&amp;b=2">Read</a></p></body></html>',
      subject: "Morning edition",
      to: "subscriber@example.net",
    },
    principal,
    providerEnvironment,
  });

  const [brandedRow] = await local.db
    .select()
    .from(messages)
    .where(eq(messages.id, branded.id));
  expect(brandedRow!.clickTrackingEnabled).toBe(true);
  expect(brandedRow!.openTrackingEnabled).toBe(true);
  const hrefMatch = brandedRow!.html!.match(/href="([^"]+)"/);
  expect(hrefMatch).toBeTruthy();
  const trackedUrl = new URL(hrefMatch![1]!.replaceAll("&amp;", "&"));
  expect(trackedUrl.origin).toBe("https://links.news.example.net");
  expect(trackedUrl.searchParams.get("u")).toBe("https://reader.example/story?a=1&b=2");
  const sig = trackedUrl.pathname.split("/").at(-1) ?? "";
  expect(
    verifyClickTrackingSignature({
      messageId: branded.id,
      signature: sig,
      targetUrl: "https://reader.example/story?a=1&b=2",
    }),
  ).toBe(true);
  expect(brandedRow!.html).toContain(`https://paperboy.example/o/${branded.id}/`);

  // 2. Clearing trackingSubdomain falls back to PAPERBOY_PUBLIC_URL.
  await local.db
    .update(domains)
    .set({ clickTrackingSubdomain: null })
    .where(eq(domains.id, domainId));
  const defaultOrigin = await queueEmail({
    payload: {
      from: "News <editor@news.example.net>",
      html: '<html><body><a href="https://reader.example/default">Default</a></body></html>',
      subject: "Default origin",
      to: "subscriber@example.net",
    },
    principal,
    providerEnvironment,
  });
  const [defaultRow] = await local.db
    .select()
    .from(messages)
    .where(eq(messages.id, defaultOrigin.id));
  expect(defaultRow!.html).toContain(`https://paperboy.example/c/${defaultOrigin.id}/`);

  // 3. Organization invitation emails never receive click or open tracking.
  const invite = await queueEmail({
    payload: {
      from: "News <editor@news.example.net>",
      html: '<html><body><a href="https://paperboy.example/invite/secret">Accept</a></body></html>',
      subject: "You are invited",
      tags: [{ name: "organization_invite", value: "1" }],
      to: "invitee@example.net",
    },
    principal,
    providerEnvironment,
  });
  const [inviteRow] = await local.db
    .select()
    .from(messages)
    .where(eq(messages.id, invite.id));
  expect(inviteRow!.clickTrackingEnabled).toBe(false);
  expect(inviteRow!.openTrackingEnabled).toBe(false);
  expect(inviteRow!.html).toContain("https://paperboy.example/invite/secret");
  expect(inviteRow!.html).not.toContain("/c/");
  expect(inviteRow!.html).not.toContain("/o/");
});

test("queueEmail enforces idempotency replay, conflict, and 24h expiry", async () => {
  const { principal } = await seedPrincipal("test");
  const payload = {
    from: "sender@example.com",
    subject: "Idempotent letter",
    text: "Hello",
    to: "reader@example.net",
  };

  const first = await queueEmail({
    idempotencyKey: "idem-key-1",
    payload,
    principal,
  });
  expect(first.replayed).toBe(false);

  const replay = await queueEmail({
    idempotencyKey: "idem-key-1",
    payload,
    principal,
  });
  expect(replay.id).toBe(first.id);
  expect(replay.replayed).toBe(true);

  const conflict = await rejection(
    queueEmail({
      idempotencyKey: "idem-key-1",
      payload: { ...payload, subject: "Different subject" },
      principal,
    }),
  );
  expect(conflict instanceof EmailError && conflict.code === "IDEMPOTENCY_CONFLICT").toBe(true);

  // Backdate original row past 24h TTL so the key can be reused with a new payload.
  await local.db
    .update(messages)
    .set({ createdAt: new Date(Date.now() - 25 * 60 * 60 * 1000) })
    .where(eq(messages.id, first.id));

  const reused = await queueEmail({
    idempotencyKey: "idem-key-1",
    payload: { ...payload, subject: "Fresh after expiry" },
    principal,
  });
  expect(reused.id).not.toBe(first.id);
  expect(reused.replayed).toBe(false);
});

test("queueEmail uploads attachments in position order and cleans up stored blobs on failure", async () => {
  const { principal } = await seedPrincipal("test");
  const stored = new Map<string, Buffer>();
  const store: AttachmentStore = {
    async delete(storageKey) {
      stored.delete(storageKey);
    },
    async read(storageKey) {
      const value = stored.get(storageKey);
      if (!value) throw new Error("missing");
      return value;
    },
    async put({ content, storageKey }) {
      stored.set(storageKey, Buffer.from(content));
    },
  };

  const queued = await queueEmail({
    attachmentStore: store,
    payload: {
      attachments: [
        {
          content: Buffer.from("first").toString("base64"),
          content_type: "text/plain",
          filename: "first.txt",
        },
        {
          content: Buffer.from("second").toString("base64"),
          content_type: "text/plain",
          filename: "second.txt",
        },
      ],
      from: "sender@example.com",
      subject: "Two files",
      text: "See attached",
      to: "reader@example.net",
    },
    principal,
  });

  const rows = await local.db
    .select()
    .from(messageAttachments)
    .where(eq(messageAttachments.messageId, queued.id))
    .orderBy(asc(messageAttachments.position));
  expect(rows.map((r) => [r.position, r.filename])).toEqual([
    [0, "first.txt"],
    [1, "second.txt"],
  ]);
  expect(stored.size).toBe(2);

  // If the second attachment put fails, the first uploaded blob is deleted cleanly.
  const partialStored = new Set<string>();
  let calls = 0;
  const failingStore: AttachmentStore = {
    async delete(storageKey) {
      partialStored.delete(storageKey);
    },
    async read() {
      throw new Error("missing");
    },
    async put({ storageKey }) {
      calls += 1;
      if (calls === 2) throw new Error("R2 transient failure");
      // Finish slightly after the sibling rejection to verify in-flight cleanup.
      await Bun.sleep(10);
      partialStored.add(storageKey);
    },
  };

  await expect(
    queueEmail({
      attachmentStore: failingStore,
      payload: {
        attachments: [
          {
            content: Buffer.from("one").toString("base64"),
            content_type: "text/plain",
            filename: "one.txt",
          },
          {
            content: Buffer.from("two").toString("base64"),
            content_type: "text/plain",
            filename: "two.txt",
          },
        ],
        from: "sender@example.com",
        subject: "Will fail",
        text: "See attached",
        to: "reader@example.net",
      },
      principal,
    }),
  ).rejects.toThrow("R2 transient failure");
  expect(partialStored.size).toBe(0);
});

test("flushJobDispatches drains cascading dispatches and absorbs rejections cleanly", async () => {
  const order: string[] = [];
  waitUntilBackground(
    (async () => {
      await Promise.resolve();
      order.push("outer");
      waitUntilBackground(
        (async () => {
          await Promise.resolve();
          order.push("nested");
        })(),
      );
    })(),
  );
  waitUntilBackground(Promise.reject(new Error("expected background failure")));

  await flushJobDispatches();
  expect(order).toEqual(["outer", "nested"]);
});

test("queueEmailBatch authorizes API-key creator once up front and fails fast for removed members", async () => {
  const { orgId, principal } = await seedPrincipal("test");
  await expect(
    queueEmailBatch({
      payloads: [
        { from: "sender@example.com", subject: "One", text: "Hi", to: "a@example.net" },
        { from: "sender@example.com", subject: "Two", text: "Hi", to: "b@example.net" },
      ],
      principal: { ...principal, actorUserId: crypto.randomUUID(), orgId },
    }),
  ).rejects.toBeInstanceOf(AuthorizationError);

  const ok = await queueEmailBatch({
    payloads: [
      { from: "sender@example.com", subject: "One", text: "Hi", to: "a@example.net" },
      { from: "sender@example.com", subject: "Two", text: "Hi", to: "b@example.net" },
    ],
    principal,
  });
  expect(ok.every((item) => item.ok)).toBe(true);
});

test("a batch sent again with its key returns what was accepted and queues only the rest", async () => {
  const { orgId, principal } = await seedPrincipal("test");
  const email = (name: string, changes = {}) => ({
    from: "sender@example.com",
    subject: name,
    text: "Hi",
    to: `${name}@example.net`,
    ...changes,
  });
  const list = [email("ann"), email("blocked"), email("cy")];
  const send = (payloads: unknown[], idempotencyKey?: string) =>
    queueEmailBatch({ idempotencyKey, payloads, principal });
  const ids = (batch: Awaited<ReturnType<typeof send>>) =>
    batch.map((item) => (item.ok ? item.message.id : (item.error as { code: string }).code));
  const stored = async () =>
    (await local.db.select({ subject: messages.subject }).from(messages)).map(({ subject }) => subject).sort();

  await local.db.insert(emailSuppressions).values({ email: "blocked@example.net", orgId, reason: "manual" });
  const first = ids(await send(list, "monday"));
  expect(first).toEqual([expect.any(String), "RECIPIENT_SUPPRESSED", expect.any(String)]);
  expect(await stored()).toEqual(["ann", "cy"]);

  // The refused address is allowed again, and the client sends its list again, twice at once.
  await local.db.delete(emailSuppressions);
  const [again, together] = (await Promise.all([send(list, "monday"), send(list, "monday")])).map(ids);
  expect(again).toEqual(together);
  expect([again![0], again![2]]).toEqual([first[0], first[2]]);
  expect(await stored()).toEqual(["ann", "blocked", "cy"]);

  // Another email in a used place is refused, not mistaken for the first one.
  expect(ids(await send([email("dee"), list[1], list[2]], "monday"))).toEqual([
    "IDEMPOTENCY_CONFLICT",
    again![1],
    again![2],
  ]);
  // An email's own key counts wherever it stands in a list, and in a single send.
  const own = email("eve", { idempotency_key: "eve-1" });
  const [one] = ids(await send([own], "tuesday"));
  expect(ids(await send([email("fay"), own], "wednesday"))[1]).toBe(one!);
  expect((await queueEmail({ idempotencyKey: "eve-1", payload: email("eve"), principal })).id).toBe(one!);
  // Without a key every list is new.
  await send([email("gus")]);
  await send([email("gus")]);
  expect(await stored()).toEqual(["ann", "blocked", "cy", "eve", "fay", "gus", "gus"]);
});

test("queueEmail fails closed and cleans up attachments on concurrent API key revocation or creator demotion", async () => {
  const { db } = local;

  const makeStore = () => {
    const stored = new Map<string, Buffer>();
    const store: AttachmentStore = {
      async delete(storageKey) {
        stored.delete(storageKey);
      },
      async read(storageKey) {
        const value = stored.get(storageKey);
        if (!value) throw new Error("missing");
        return value;
      },
      async put({ content, storageKey }) {
        stored.set(storageKey, Buffer.from(content));
      },
    };
    return { store, stored };
  };

  const payload = {
    attachments: [
      {
        content: Buffer.from("secret-attachment").toString("base64"),
        content_type: "text/plain",
        filename: "note.txt",
      },
    ],
    from: "sender@example.com",
    subject: "Race test",
    text: "Hello",
    to: "reader@example.net",
  };

  // 1. Concurrent API key revocation before write batch leaves zero DB rows and deletes uploaded blob.
  {
    const { orgId, principal } = await seedPrincipal("test");
    const { store, stored } = makeStore();
    const revokeRace = interleaveBeforeNextBatch(local, async () => {
      await db
        .update(apiKeys)
        .set({ revokedAt: new Date() })
        .where(eq(apiKeys.id, principal.apiKeyId!));
    });
    try {
      await expect(
        queueEmail({ attachmentStore: store, payload, principal }),
      ).rejects.toBeInstanceOf(AuthorizationError);
    } finally {
      revokeRace.restore();
    }
    expect(revokeRace.fired()).toBe(true);
    expect(stored.size).toBe(0);
    expect(
      await db.select({ id: messages.id }).from(messages).where(eq(messages.orgId, orgId)),
    ).toHaveLength(0);
    expect(await db.select({ id: events.id }).from(events)).toHaveLength(0);
    expect(await db.select({ id: messageAttachments.id }).from(messageAttachments)).toHaveLength(0);
    expect(
      await db
        .select({ acceptedCount: sendRateLimitWindows.acceptedCount })
        .from(sendRateLimitWindows)
        .where(eq(sendRateLimitWindows.orgId, orgId)),
    ).toHaveLength(0);
  }

  // 2. Concurrent creator demotion before write batch leaves zero DB rows and deletes uploaded blob.
  {
    const { orgId, principal, userId } = await seedPrincipal("test");
    const { store, stored } = makeStore();
    const demoteRace = interleaveBeforeNextBatch(local, async () => {
      await db
        .update(orgMembers)
        .set({ role: "member" })
        .where(and(eq(orgMembers.orgId, orgId), eq(orgMembers.userId, userId)));
    });
    try {
      await expect(
        queueEmail({ attachmentStore: store, payload, principal }),
      ).rejects.toBeInstanceOf(AuthorizationError);
    } finally {
      demoteRace.restore();
    }
    expect(demoteRace.fired()).toBe(true);
    expect(stored.size).toBe(0);
    expect(
      await db.select({ id: messages.id }).from(messages).where(eq(messages.orgId, orgId)),
    ).toHaveLength(0);
    expect(await db.select({ id: events.id }).from(events)).toHaveLength(0);
    expect(await db.select({ id: messageAttachments.id }).from(messageAttachments)).toHaveLength(0);
    expect(
      await db
        .select({ acceptedCount: sendRateLimitWindows.acceptedCount })
        .from(sendRateLimitWindows)
        .where(eq(sendRateLimitWindows.orgId, orgId)),
    ).toHaveLength(0);
  }
});
