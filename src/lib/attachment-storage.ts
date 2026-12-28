import { createHash, timingSafeEqual } from "node:crypto";
import { isAbsolute, parse, resolve, sep } from "node:path";

export type AttachmentStore = {
  delete: (storageKey: string) => Promise<void>;
  put: (input: { content: Buffer; storageKey: string }) => Promise<void>;
  read: (storageKey: string) => Promise<Buffer>;
};

export type AttachmentStorageErrorCode =
  | "CONFIGURATION_INVALID"
  | "DELETE_FAILED"
  | "INTEGRITY_FAILED"
  | "READ_FAILED"
  | "WRITE_FAILED";

export class AttachmentStorageError extends Error {
  constructor(readonly code: AttachmentStorageErrorCode) {
    super(code);
    this.name = "AttachmentStorageError";
  }
}

const UUID_SOURCE =
  "[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}";
const UUID_PATTERN = new RegExp(`^${UUID_SOURCE}$`, "i");
const STORAGE_KEY_PATTERN = new RegExp(
  `^${UUID_SOURCE}/${UUID_SOURCE}/${UUID_SOURCE}\\.blob$`,
  "i",
);
const OBJECT_PREFIX_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9/_-]{0,127}$/;
const MAX_STORED_ATTACHMENT_BYTES = 10 * 1024 * 1024;

/**
 * The subset of the Workers R2 binding (`R2Bucket`) this module uses. Declared
 * structurally so the module type-checks outside the Workers runtime.
 */
export type R2BucketLike = {
  delete: (key: string) => Promise<void>;
  get: (key: string) => Promise<{
    arrayBuffer: () => Promise<ArrayBuffer>;
    body?: ReadableStream | null;
    size: number;
  } | null>;
  put: (
    key: string,
    value: ArrayBuffer | ArrayBufferView,
    options?: {
      httpMetadata?: { cacheControl?: string; contentType?: string };
      onlyIf?: { etagDoesNotMatch?: string };
      sha256?: string;
    },
  ) => Promise<unknown | null>;
};

type R2AttachmentStoreOptions = {
  bucket?: R2BucketLike;
  prefix?: string;
};

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

function storageRoot(configuredRoot?: string): string {
  const configured =
    configuredRoot ?? process.env.PAPERBOY_ATTACHMENT_STORAGE_PATH;
  if (typeof configured !== "string" || CONTROL_CHARS.test(configured)) {
    throw new AttachmentStorageError("CONFIGURATION_INVALID");
  }
  const root = configured.trim();

  if (
    !root ||
    !isAbsolute(root) ||
    resolve(root) === parse(resolve(root)).root
  ) {
    throw new AttachmentStorageError("CONFIGURATION_INVALID");
  }

  return resolve(root);
}

function storedPath(root: string, storageKey: string): string {
  if (!STORAGE_KEY_PATTERN.test(storageKey)) {
    throw new AttachmentStorageError("INTEGRITY_FAILED");
  }

  const path = resolve(root, storageKey);

  if (!path.startsWith(`${root}${sep}`)) {
    throw new AttachmentStorageError("INTEGRITY_FAILED");
  }

  return path;
}

function objectPrefix(value: string | undefined): string {
  if (value !== undefined && CONTROL_CHARS.test(value)) {
    throw new AttachmentStorageError("CONFIGURATION_INVALID");
  }
  const configured = (value ?? "attachments").trim().replace(/\/+$/, "");

  if (
    !configured ||
    configured.includes("//") ||
    !OBJECT_PREFIX_PATTERN.test(configured)
  ) {
    throw new AttachmentStorageError("CONFIGURATION_INVALID");
  }

  return configured;
}

/**
 * Object key for a storage key: `<prefix>/<org>/<message>/<attachment>.blob`.
 * The layout matches the former S3 driver, so S3 objects copy to R2 one-to-one.
 */
export function attachmentObjectKey(prefix: string, storageKey: string): string {
  const normalizedPrefix = objectPrefix(prefix);
  if (!STORAGE_KEY_PATTERN.test(storageKey)) {
    throw new AttachmentStorageError("INTEGRITY_FAILED");
  }

  return `${normalizedPrefix}/${storageKey}`;
}

export function attachmentStorageKey(input: {
  attachmentId: string;
  messageId: string;
  orgId: string;
}): string {
  if (
    !UUID_PATTERN.test(input.attachmentId) ||
    !UUID_PATTERN.test(input.messageId) ||
    !UUID_PATTERN.test(input.orgId)
  ) {
    throw new AttachmentStorageError("INTEGRITY_FAILED");
  }

  return `${input.orgId}/${input.messageId}/${input.attachmentId}.blob`;
}

/**
 * Filesystem driver for local scripts and tests only. `node:fs` is not
 * available on Workers, so it is imported lazily and never loaded there.
 */
export function createLocalAttachmentStore(
  configuredRoot?: string,
): AttachmentStore {
  const fs = () => import("node:fs/promises");
  return {
    async delete(storageKey) {
      const root = storageRoot(configuredRoot);
      const path = storedPath(root, storageKey);

      const { unlink } = await fs();
      try {
        await unlink(path);
      } catch (error) {
        if (
          error &&
          typeof error === "object" &&
          "code" in error &&
          error.code === "ENOENT"
        ) {
          return;
        }

        throw new AttachmentStorageError("DELETE_FAILED");
      }
    },

    async put({ content, storageKey }) {
      const root = storageRoot(configuredRoot);
      const path = storedPath(root, storageKey);
      if (content.length > MAX_STORED_ATTACHMENT_BYTES) {
        throw new AttachmentStorageError("INTEGRITY_FAILED");
      }
      const parent = path.slice(0, path.lastIndexOf(sep));
      const { chmod, mkdir, open, unlink } = await fs();
      let handle: Awaited<ReturnType<typeof open>> | null = null;
      let created = false;

      try {
        await mkdir(root, { mode: 0o700, recursive: true });
        await chmod(root, 0o700);
        await mkdir(parent, { mode: 0o700, recursive: true });
        await chmod(parent, 0o700);
        handle = await open(path, "wx", 0o600);
        created = true;
        await handle.writeFile(content);
        await handle.sync();
      } catch {
        if (handle) {
          await handle.close().catch(() => undefined);
          handle = null;
        }

        if (created) {
          await unlink(path).catch(() => undefined);
        }
        throw new AttachmentStorageError("WRITE_FAILED");
      } finally {
        await handle?.close();
      }
    },

    async read(storageKey) {
      const root = storageRoot(configuredRoot);
      const path = storedPath(root, storageKey);

      const { constants, open } = await fs();
      const flags =
        (constants?.O_RDONLY ?? 0) |
        (constants?.O_NOFOLLOW ?? 0) |
        (constants?.O_NONBLOCK ?? 0);
      let handle: Awaited<ReturnType<typeof open>>;
      try {
        handle = await open(path, flags);
      } catch {
        throw new AttachmentStorageError("READ_FAILED");
      }

      try {
        let info: Awaited<ReturnType<typeof handle.stat>>;
        try {
          info = await handle.stat();
        } catch {
          throw new AttachmentStorageError("READ_FAILED");
        }
        if (!info.isFile()) {
          throw new AttachmentStorageError("READ_FAILED");
        }
        if (info.size > MAX_STORED_ATTACHMENT_BYTES) {
          throw new AttachmentStorageError("INTEGRITY_FAILED");
        }

        const chunks: Buffer[] = [];
        let totalBytes = 0;
        const scratch = Buffer.allocUnsafe(64 * 1024);
        while (true) {
          let bytesRead: number;
          try {
            ({ bytesRead } = await handle.read(
              scratch,
              0,
              scratch.length,
              null,
            ));
          } catch {
            throw new AttachmentStorageError("READ_FAILED");
          }
          if (bytesRead === 0) break;
          if (bytesRead > MAX_STORED_ATTACHMENT_BYTES - totalBytes) {
            throw new AttachmentStorageError("INTEGRITY_FAILED");
          }
          chunks.push(Buffer.from(scratch.subarray(0, bytesRead)));
          totalBytes += bytesRead;
        }
        return Buffer.concat(chunks, totalBytes);
      } finally {
        await handle.close().catch(() => undefined);
      }
    },
  };
}

function workerAttachmentBucket(): R2BucketLike | null {
  const env = (globalThis as { __PAPERBOY_ENV__?: { ATTACHMENTS?: R2BucketLike } })
    .__PAPERBOY_ENV__;
  return env?.ATTACHMENTS ?? null;
}

/**
 * Cloudflare R2 driver (binding `ATTACHMENTS`). Objects are written once
 * (`If-None-Match: *` semantics), with the SHA-256 checked by R2 on upload and
 * again by `verifyStoredAttachment` on read.
 */
export function createR2AttachmentStore(
  options: R2AttachmentStoreOptions = {},
): AttachmentStore {
  const prefix = objectPrefix(
    options.prefix ??
      process.env.PAPERBOY_ATTACHMENT_R2_PREFIX ??
      process.env.PAPERBOY_ATTACHMENT_S3_PREFIX,
  );
  const bucket = () => {
    const resolved = options.bucket ?? workerAttachmentBucket();
    if (!resolved) throw new AttachmentStorageError("CONFIGURATION_INVALID");
    return resolved;
  };

  return {
    async delete(storageKey) {
      const key = attachmentObjectKey(prefix, storageKey);
      try {
        await bucket().delete(key);
      } catch (error) {
        if (error instanceof AttachmentStorageError) throw error;
        throw new AttachmentStorageError("DELETE_FAILED");
      }
    },

    async put({ content, storageKey }) {
      const key = attachmentObjectKey(prefix, storageKey);
      if (content.length > MAX_STORED_ATTACHMENT_BYTES) {
        throw new AttachmentStorageError("INTEGRITY_FAILED");
      }

      let stored: unknown;
      try {
        stored = await bucket().put(key, content, {
          httpMetadata: {
            cacheControl: "no-store",
            contentType: "application/octet-stream",
          },
          onlyIf: { etagDoesNotMatch: "*" },
          sha256: createHash("sha256").update(content).digest("hex"),
        });
      } catch (error) {
        if (error instanceof AttachmentStorageError) throw error;
        throw new AttachmentStorageError("WRITE_FAILED");
      }
      // A null result means the precondition failed: the key already exists.
      if (!stored) throw new AttachmentStorageError("WRITE_FAILED");
    },

    async read(storageKey) {
      const key = attachmentObjectKey(prefix, storageKey);
      let object: Awaited<ReturnType<R2BucketLike["get"]>>;
      try {
        object = await bucket().get(key);
      } catch (error) {
        if (error instanceof AttachmentStorageError) throw error;
        throw new AttachmentStorageError("READ_FAILED");
      }

      if (!object) throw new AttachmentStorageError("READ_FAILED");
      if (
        typeof object.size !== "number" ||
        !Number.isFinite(object.size) ||
        object.size < 0 ||
        object.size > MAX_STORED_ATTACHMENT_BYTES
      ) {
        await object.body?.cancel().catch(() => undefined);
        throw new AttachmentStorageError("INTEGRITY_FAILED");
      }

      if (object.body && typeof object.body.getReader === "function") {
        const reader = object.body.getReader();
        const chunks: Uint8Array[] = [];
        let totalBytes = 0;
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (!value) continue;
            if (value.byteLength > MAX_STORED_ATTACHMENT_BYTES - totalBytes) {
              await reader.cancel().catch(() => undefined);
              throw new AttachmentStorageError("INTEGRITY_FAILED");
            }
            chunks.push(value);
            totalBytes += value.byteLength;
          }
        } catch (error) {
          await reader.cancel().catch(() => undefined);
          if (error instanceof AttachmentStorageError) throw error;
          throw new AttachmentStorageError("READ_FAILED");
        } finally {
          reader.releaseLock();
        }
        return Buffer.concat(chunks, totalBytes);
      }

      let bytes: Buffer;
      try {
        bytes = Buffer.from(await object.arrayBuffer());
      } catch {
        throw new AttachmentStorageError("READ_FAILED");
      }
      if (bytes.length > MAX_STORED_ATTACHMENT_BYTES) {
        throw new AttachmentStorageError("INTEGRITY_FAILED");
      }
      return bytes;
    },
  };
}

/**
 * Pick the driver from PAPERBOY_ATTACHMENT_STORAGE_DRIVER: `r2` (Workers) or
 * `local` (scripts/tests). Unset defaults to `r2` when the `ATTACHMENTS`
 * binding is present, otherwise `local`. The S3 driver was removed with the
 * move to Cloudflare; copy `attachments/...` objects from S3 to R2 unchanged.
 */
export function createConfiguredAttachmentStore(
  environment: Readonly<Record<string, string | undefined>> = process.env,
): AttachmentStore {
  const rawDriver = environment.PAPERBOY_ATTACHMENT_STORAGE_DRIVER;
  if (rawDriver !== undefined && CONTROL_CHARS.test(rawDriver)) {
    throw new AttachmentStorageError("CONFIGURATION_INVALID");
  }
  const driver =
    rawDriver?.trim() || (workerAttachmentBucket() ? "r2" : "local");

  if (driver === "r2") {
    return createR2AttachmentStore({
      prefix:
        environment.PAPERBOY_ATTACHMENT_R2_PREFIX ??
        environment.PAPERBOY_ATTACHMENT_S3_PREFIX,
    });
  }

  if (driver === "local") {
    return createLocalAttachmentStore(
      environment.PAPERBOY_ATTACHMENT_STORAGE_PATH,
    );
  }

  throw new AttachmentStorageError("CONFIGURATION_INVALID");
}

/**
 * The app-wide store. Configuration is resolved on each call, because Worker
 * bindings and string vars are only available once a handler has bound env.
 * Tests may replace its methods (e.g. `Object.assign(attachmentStore, ...)`).
 */
export const attachmentStore: AttachmentStore = {
  delete: (storageKey) => createConfiguredAttachmentStore().delete(storageKey),
  put: (input) => createConfiguredAttachmentStore().put(input),
  read: (storageKey) => createConfiguredAttachmentStore().read(storageKey),
};

export function verifyStoredAttachment(input: {
  content: Buffer;
  contentSha256: string;
  size: number;
}) {
  if (
    input.content.length !== input.size ||
    !/^[0-9a-f]{64}$/i.test(input.contentSha256)
  ) {
    throw new AttachmentStorageError("INTEGRITY_FAILED");
  }

  const digest = createHash("sha256").update(input.content).digest();
  const expected = Buffer.from(input.contentSha256, "hex");

  if (!timingSafeEqual(digest, expected)) {
    throw new AttachmentStorageError("INTEGRITY_FAILED");
  }
}
