import { afterEach, beforeEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { installTestDatabase, type LocalDatabase } from "../src/db/local";
import { webhookDeliveries, webhookEndpoints } from "../src/db/schema";
import {
  AttachmentStorageError,
  attachmentObjectKey,
  attachmentStorageKey,
  createLocalAttachmentStore,
  createR2AttachmentStore,
  type R2BucketLike,
} from "../src/lib/attachment-storage";
import { postgresWebhookStore } from "../src/lib/postgres-webhook-store";
import {
  encryptWebhookSigningSecret,
  createWebhookSigningSecret,
} from "../src/lib/webhook-core";
import {
  createDohResolver,
  postWebhook,
  WebhookDeliveryError,
  type WebhookClaim,
} from "../src/lib/webhook-worker-core";
import { seedOrg } from "./helpers/d1-seed";

// --- DNS-over-HTTPS resolver (replaces node:dns on Workers) -----------------

function dohFetch(
  records: Record<string, { A?: string[]; AAAA?: string[]; status?: number }>,
) {
  const calls: string[] = [];
  const fetcher = (async (
    input: string | URL | Request,
    init?: RequestInit,
  ) => {
    const url = new URL(String(input));
    calls.push(url.toString());
    expect(new Headers(init?.headers).get("accept")).toBe(
      "application/dns-json",
    );
    const name = url.searchParams.get("name") as string;
    const type = url.searchParams.get("type") as "A" | "AAAA";
    const entry = records[name];
    const typeCode = type === "A" ? 1 : 28;
    return Response.json({
      Answer: [
        // A CNAME hop the resolver must ignore.
        { data: "alias.example.net.", name, type: 5 },
        ...(entry?.[type] ?? []).map((data) => ({
          data,
          name,
          type: typeCode,
        })),
      ],
      Status: entry?.status ?? (entry ? 0 : 3),
    });
  }) as typeof fetch;
  return { calls, fetcher };
}

test("DoH resolver queries cloudflare-dns.com for A and AAAA records", async () => {
  const { calls, fetcher } = dohFetch({
    "hooks.example.com": { A: ["93.184.216.34"], AAAA: ["2606:2800:220:1::1"] },
  });
  const resolve = createDohResolver({ fetch: fetcher });
  expect(await resolve("hooks.example.com")).toEqual([
    "93.184.216.34",
    "2606:2800:220:1::1",
  ]);
  expect(
    calls.every((url) =>
      url.startsWith("https://cloudflare-dns.com/dns-query?"),
    ),
  ).toBe(true);
  expect(
    calls.map((url) => new URL(url).searchParams.get("type")).sort(),
  ).toEqual(["A", "AAAA"]);
  // IP literals skip the lookup.
  expect(await resolve("[::1]")).toEqual(["::1"]);
  expect(await resolve("10.0.0.1")).toEqual(["10.0.0.1"]);
  expect(calls).toHaveLength(2);
});

test("DoH resolver fails on NXDOMAIN-only and resolver errors", async () => {
  const { fetcher } = dohFetch({ "broken.example.com": { status: 2 } });
  const resolve = createDohResolver({ fetch: fetcher });
  await expect(resolve("missing.example.com")).rejects.toThrow();
  await expect(resolve("broken.example.com")).rejects.toThrow();
});

test("DoH resolver refuses redirects and enforces 256 KiB response cap", async () => {
  const redirectModes: Array<RequestRedirect | undefined> = [];
  let cancelled = false;
  const resolveHeaderCap = createDohResolver({
    fetch: (async (_input: string | URL | Request, init?: RequestInit) => {
      redirectModes.push(init?.redirect);
      return new Response(
        new ReadableStream({
          cancel() {
            cancelled = true;
          },
          start(controller) {
            controller.enqueue(new Uint8Array(32));
          },
        }),
        { headers: { "content-length": String(300 * 1024) }, status: 200 },
      );
    }) as unknown as typeof fetch,
  });
  await expect(resolveHeaderCap("hooks.example.com")).rejects.toThrow(/size limit/);
  expect(redirectModes).toEqual(["manual", "manual"]);
  expect(cancelled).toBe(true);

  const resolveRedirect = createDohResolver({
    fetch: (async () =>
      new Response(null, {
        headers: { location: "https://attacker.example" },
        status: 302,
      })) as unknown as typeof fetch,
  });
  await expect(resolveRedirect("hooks.example.com")).rejects.toThrow(/HTTP 302/);

  const resolveStreamCap = createDohResolver({
    fetch: (async () =>
      new Response(
        new ReadableStream({
          pull(controller) {
            controller.enqueue(new Uint8Array(64 * 1024));
          },
        }),
        { status: 200 },
      )) as unknown as typeof fetch,
  });
  await expect(resolveStreamCap("hooks.example.com")).rejects.toThrow(/size limit/);
});

const encryptionKey = Buffer.alloc(32, 9);
function claimFor(url: string): WebhookClaim {
  const orgId = crypto.randomUUID();
  const endpointId = crypto.randomUUID();
  return {
    attemptCount: 1,
    body: "{}",
    encryptedSecret: encryptWebhookSigningSecret({
      context: { endpointId, orgId },
      encryptionKey,
      secret: createWebhookSigningSecret(),
    }),
    endpointId,
    eventId: crypto.randomUUID(),
    id: crypto.randomUUID(),
    orgId,
    url,
  };
}

test("postWebhook blocks hosts that resolve to private addresses via DoH", async () => {
  const previous = process.env.PAPERBOY_WEBHOOK_ALLOW_PRIVATE_NETWORKS;
  delete process.env.PAPERBOY_WEBHOOK_ALLOW_PRIVATE_NETWORKS;
  try {
    const { fetcher } = dohFetch({
      "internal.example.com": { A: ["10.0.0.1"] },
    });
    let delivered = false;
    const error = await postWebhook({
      claim: claimFor("https://internal.example.com/hook"),
      encryptionKey,
      fetch: (async () => {
        delivered = true;
        return new Response(null, { status: 204 });
      }) as unknown as typeof fetch,
      resolve: createDohResolver({ fetch: fetcher }),
    }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(WebhookDeliveryError);
    expect((error as WebhookDeliveryError).failure).toMatchObject({
      code: "webhook_destination_blocked",
      retryable: false,
    });
    expect(delivered).toBe(false);

    const { fetcher: publicDns } = dohFetch({
      "hooks.example.com": { A: ["93.184.216.34"] },
    });
    const status = await postWebhook({
      claim: claimFor("https://hooks.example.com/hook"),
      encryptionKey,
      fetch: (async () =>
        new Response(null, { status: 204 })) as unknown as typeof fetch,
      resolve: createDohResolver({ fetch: publicDns }),
    });
    expect(status).toBe(204);
  } finally {
    if (previous !== undefined)
      process.env.PAPERBOY_WEBHOOK_ALLOW_PRIVATE_NETWORKS = previous;
  }
});

// --- R2 attachment driver ----------------------------------------------------

function fakeBucket() {
  const objects = new Map<string, { bytes: Uint8Array; sha256?: string }>();
  const bucket: R2BucketLike = {
    delete: async (key) => {
      objects.delete(key);
    },
    get: async (key) => {
      const object = objects.get(key);
      if (!object) return null;
      return {
        arrayBuffer: async () => object.bytes.slice().buffer,
        body: null,
        size: object.bytes.byteLength,
      };
    },
    put: async (key, value, options) => {
      if (options?.onlyIf?.etagDoesNotMatch === "*" && objects.has(key))
        return null;
      const bytes = new Uint8Array(
        ArrayBuffer.isView(value)
          ? value.buffer.slice(
              value.byteOffset,
              value.byteOffset + value.byteLength,
            )
          : value,
      );
      const digest = createHash("sha256").update(bytes).digest("hex");
      if (options?.sha256 && options.sha256 !== digest)
        throw new Error("checksum mismatch");
      objects.set(key, { bytes, sha256: options?.sha256 });
      return { key };
    },
  };
  return { bucket, objects };
}

test("R2 driver round-trips bytes under the S3-compatible attachments/ key layout", async () => {
  const { bucket, objects } = fakeBucket();
  const store = createR2AttachmentStore({ bucket, prefix: "attachments" });
  const orgId = crypto.randomUUID();
  const messageId = crypto.randomUUID();
  const attachmentId = crypto.randomUUID();
  const storageKey = attachmentStorageKey({ attachmentId, messageId, orgId });
  const content = Buffer.from("hello r2");

  await store.put({ content, storageKey });
  expect([...objects.keys()]).toEqual([
    `attachments/${orgId}/${messageId}/${attachmentId}.blob`,
  ]);
  expect(objects.get(`attachments/${storageKey}`)?.sha256).toBe(
    createHash("sha256").update(content).digest("hex"),
  );
  expect(await store.read(storageKey)).toEqual(content);

  // Write-once: a second put to the same key fails.
  await expect(store.put({ content, storageKey })).rejects.toMatchObject({
    code: "WRITE_FAILED",
  });

  await store.delete(storageKey);
  expect(objects.size).toBe(0);
  await expect(store.read(storageKey)).rejects.toMatchObject({
    code: "READ_FAILED",
  });
});

test("R2 driver rejects oversize content and malformed keys", async () => {
  const { bucket, objects } = fakeBucket();
  const store = createR2AttachmentStore({ bucket });
  const storageKey = attachmentStorageKey({
    attachmentId: crypto.randomUUID(),
    messageId: crypto.randomUUID(),
    orgId: crypto.randomUUID(),
  });
  const error = await store
    .put({ content: Buffer.alloc(10 * 1024 * 1024 + 1), storageKey })
    .catch((caught: unknown) => caught);
  expect(error).toBeInstanceOf(AttachmentStorageError);
  expect(error).toMatchObject({ code: "INTEGRITY_FAILED" });
  await expect(store.read("../escape.blob")).rejects.toMatchObject({
    code: "INTEGRITY_FAILED",
  });
  expect(objects.size).toBe(0);
});

test("R2 driver without a binding reports a configuration error", async () => {
  const store = createR2AttachmentStore();
  const storageKey = attachmentStorageKey({
    attachmentId: crypto.randomUUID(),
    messageId: crypto.randomUUID(),
    orgId: crypto.randomUUID(),
  });
  await expect(store.read(storageKey)).rejects.toMatchObject({
    code: "CONFIGURATION_INVALID",
  });
});

test("R2 and local attachment stores reject oversized read payloads and non-file paths", async () => {
  const storageKey = attachmentStorageKey({
    attachmentId: crypto.randomUUID(),
    messageId: crypto.randomUUID(),
    orgId: crypto.randomUUID(),
  });
  const oversized = new Uint8Array(10 * 1024 * 1024 + 1);
  const deceptiveBucket: R2BucketLike = {
    delete: async () => undefined,
    get: async () => ({
      arrayBuffer: async () => oversized.buffer,
      body: null,
      size: 16,
    }),
    put: async () => ({ key: storageKey }),
  };
  const r2Store = createR2AttachmentStore({ bucket: deceptiveBucket });
  await expect(r2Store.read(storageKey)).rejects.toMatchObject({
    code: "INTEGRITY_FAILED",
  });

  const root = await mkdtemp(join(tmpdir(), "paperboy-att-dir-"));
  try {
    const dirTarget = join(root, storageKey);
    await mkdir(dirname(dirTarget), { recursive: true });
    await mkdir(dirTarget);
    const localStore = createLocalAttachmentStore(root);
    await expect(localStore.read(storageKey)).rejects.toMatchObject({
      code: "READ_FAILED",
    });

    // Reject symlinks even when they point to a valid regular file.
    const symlinkKey = attachmentStorageKey({
      attachmentId: crypto.randomUUID(),
      messageId: crypto.randomUUID(),
      orgId: crypto.randomUUID(),
    });
    const outsideFile = join(root, "outside.txt");
    await writeFile(outsideFile, "secret");
    const symlinkTarget = join(root, symlinkKey);
    await mkdir(dirname(symlinkTarget), { recursive: true });
    await symlink(outsideFile, symlinkTarget);
    await expect(localStore.read(symlinkKey)).rejects.toMatchObject({
      code: "READ_FAILED",
    });
  } finally {
    await rm(root, { force: true, recursive: true });
  }

  expect(() => attachmentObjectKey("../escape", storageKey)).toThrow(
    AttachmentStorageError,
  );
});

// --- Webhook delivery claim ----------------------------------------------------

let local: LocalDatabase;
beforeEach(() => {
  local = installTestDatabase();
});
afterEach(() => local.close());

test("exactly one of several concurrent claimers wins a webhook delivery", async () => {
  const { db } = local;
  const orgId = await seedOrg(db);
  const [endpoint] = await db
    .insert(webhookEndpoints)
    .values({
      encryptedSecret: "x".repeat(40),
      orgId,
      url: "https://hooks.example.com/a",
    })
    .returning();
  const [disabled] = await db
    .insert(webhookEndpoints)
    .values({
      enabled: false,
      encryptedSecret: "x".repeat(40),
      orgId,
      url: "https://hooks.example.com/b",
    })
    .returning();
  const { receivedEmails } = await import("../src/db/schema");
  const [email] = await db
    .insert(receivedEmails)
    .values({
      contentSha256: "a".repeat(64),
      from: "s@example.org",
      orgId,
      subject: "s",
      textBody: "t",
      to: ["r@example.net"],
    })
    .returning();
  const past = new Date(Date.now() - 1000);
  for (const endpointId of [endpoint.id, disabled.id]) {
    await db.insert(webhookDeliveries).values({
      body: "{}",
      encryptedSecret: "x".repeat(40),
      endpointId,
      nextAttemptAt: past,
      orgId,
      receivedEmailId: email.id,
      url: "https://hooks.example.com/a",
    });
  }

  const now = new Date();
  const leaseExpiresAt = new Date(now.getTime() + 60_000);
  const claims = await Promise.all(
    ["w1", "w2", "w3", "w4"].map((workerId) =>
      postgresWebhookStore.claim({ leaseExpiresAt, now, workerId }),
    ),
  );
  const winners = claims.filter(Boolean);
  expect(winners).toHaveLength(1);
  expect(winners[0]!.endpointId).toBe(endpoint.id);
  expect(winners[0]!.attemptCount).toBe(1);
  expect(winners[0]!.eventId).toBe(email.id);

  // The lease blocks re-claims until it expires; then exactly one worker takes over.
  expect(
    await postgresWebhookStore.claim({ leaseExpiresAt, now, workerId: "w5" }),
  ).toBeNull();
  const later = new Date(leaseExpiresAt.getTime() + 1);
  const takeovers = await Promise.all(
    ["w6", "w7"].map((workerId) =>
      postgresWebhookStore.claim({
        leaseExpiresAt: new Date(later.getTime() + 60_000),
        now: later,
        workerId,
      }),
    ),
  );
  expect(takeovers.filter(Boolean)).toHaveLength(1);
  expect(takeovers.find(Boolean)!.attemptCount).toBe(2);

  // A worker that lost the lease cannot complete the delivery.
  expect(
    await postgresWebhookStore.markDelivered({
      attemptCount: 1,
      deliveryId: winners[0]!.id,
      now: later,
      responseStatus: 204,
      workerId: "w1",
    }),
  ).toBe(false);
});
