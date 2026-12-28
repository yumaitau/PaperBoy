import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  test,
} from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { installTestDatabase, type LocalDatabase } from "../src/db/local";
import { receivedEmailAttachments } from "../src/db/schema";
import * as blobs from "../src/lib/attachment-storage";
import * as inbound from "../src/lib/inbound";
import * as http from "../src/lib/inbound-http";
import type { ApiKeyPrincipal } from "../src/lib/api-key-auth";
import { receivedCidCases, receivedCidMime } from "./fixtures/inbound-cid.mjs";

let local: LocalDatabase;
let storage: string;
const previousStore = { ...blobs.attachmentStore };
const previousKey = process.env.PAPERBOY_SHARE_SIGNING_KEY;

beforeAll(async () => {
  storage = await mkdtemp(join(tmpdir(), "paperboy-received-cid-"));
  process.env.PAPERBOY_SHARE_SIGNING_KEY = Buffer.alloc(32, 7).toString(
    "base64",
  );
  // The real local blob store in an owned directory, restored afterwards.
  Object.assign(
    blobs.attachmentStore,
    blobs.createLocalAttachmentStore(storage),
  );
});
afterAll(async () => {
  Object.assign(blobs.attachmentStore, previousStore);
  if (previousKey === undefined) delete process.env.PAPERBOY_SHARE_SIGNING_KEY;
  else process.env.PAPERBOY_SHARE_SIGNING_KEY = previousKey;
  await rm(storage, { force: true, recursive: true });
});
beforeEach(() => {
  local = installTestDatabase();
});
afterEach(() => local.close());

type CidCase = { expected: string | null; header: string | null; name: string };

test("real MIME CIDs survive inbound ingestion, storage and attachment responses", async () => {
  const { db } = local;
  const orgId = crypto.randomUUID();
  await db
    .insert((await import("../src/db/schema")).orgs)
    .values({ id: orgId, name: "Received CID regression" });
  const principal = {
    environment: "test",
    orgId,
    scopes: ["messages.read"],
  } as unknown as ApiKeyPrincipal;
  const services: http.InboundHttpDependencies = {
    authenticate: async () => principal,
    getAttachment: (actor, receivedEmailId, attachmentId) =>
      inbound.getReceivedEmailAttachment({
        ...actor,
        attachmentId,
        receivedEmailId,
      }),
    listAttachments: (actor, receivedEmailId) =>
      inbound.listReceivedEmailAttachments({ ...actor, receivedEmailId }),
  };

  for (const sample of receivedCidCases as CidCase[]) {
    // Ingestion must succeed even if just the CID metadata is unusable.
    const input = { payload: { email: receivedCidMime(sample) }, principal };
    const email = (await inbound.receiveInboundEmail(
      input,
    )) as inbound.ReceivedEmailRecord;
    expect(email.replayed).toBe(false);
    expect(email.html).toMatch(/src="cid:logo@example.com"/);
    const [stored] = await db
      .select()
      .from(receivedEmailAttachments)
      .where(eq(receivedEmailAttachments.receivedEmailId, email.id));
    expect(stored.contentId).toBe(sample.expected);
    expect(await blobs.attachmentStore.read(stored.storageKey)).toEqual(
      Buffer.from("image"),
    );
    const request = new Request(
      `https://paperboy.test/api/v1/received-emails/${email.id}/attachments`,
    );
    const list = await http.handleListReceivedEmailAttachmentsRequest(
      request,
      email.id,
      services,
    );
    expect(list.status).toBe(200);
    const { data } = (await list.json()) as {
      data: { content_id: string | null; id: string }[];
    };
    expect(data).toHaveLength(1);
    expect(data[0].content_id).toBe(sample.expected);
    expect(data[0].id).toBe(stored.id);
    const get = await http.handleGetReceivedEmailAttachmentRequest(
      request,
      email.id,
      stored.id,
      services,
    );
    expect(get.status).toBe(200);
    expect(
      ((await get.json()) as { content_id: string | null }).content_id,
    ).toBe(sample.expected);
    const replay = (await inbound.receiveInboundEmail(
      input,
    )) as inbound.ReceivedEmailRecord;
    expect(replay.id).toBe(email.id);
    expect(replay.replayed).toBe(true);
    expect(
      await inbound.listReceivedEmailAttachments({
        ...principal,
        receivedEmailId: email.id,
      }),
    ).toHaveLength(1);
  }
});
