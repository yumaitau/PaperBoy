import { afterEach, beforeEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { installTestDatabase, type LocalDatabase } from "../src/db/local";
import {
  receivedEmailAttachments,
  receivedEmails,
  webhookDeliveries,
  webhookEndpoints,
} from "../src/db/schema";
import { mailboxAddress } from "../src/lib/email-core";
import { MAX_INBOUND_RAW_BYTES } from "../src/lib/inbound-core";
import { setJobQueueProducer, type JobMessage } from "../src/lib/job-queue";
import {
  handleInboundEmail,
  type InboundEmailMessage,
} from "../worker/inbound-email";
import {
  seedOrg,
  seedVerifiedDomain,
  withLiveSmtpProvider,
} from "./helpers/d1-seed";

let local: LocalDatabase;
let restoreSmtp: () => void;
let sent: JobMessage[];
beforeEach(() => {
  local = installTestDatabase();
  restoreSmtp = withLiveSmtpProvider();
  sent = [];
  setJobQueueProducer({
    send: async (body) => {
      sent.push(body);
    },
  });
});
afterEach(() => {
  setJobQueueProducer(null);
  restoreSmtp();
  local.close();
});

/** Runs with attachments stored in a temporary directory. */
async function withAttachmentStorage(run: () => Promise<void>) {
  const directory = await mkdtemp(join(tmpdir(), "paperboy-inbound-"));
  const previous = {
    PAPERBOY_ATTACHMENT_STORAGE_DRIVER: process.env.PAPERBOY_ATTACHMENT_STORAGE_DRIVER,
    PAPERBOY_ATTACHMENT_STORAGE_PATH: process.env.PAPERBOY_ATTACHMENT_STORAGE_PATH,
  };
  Object.assign(process.env, {
    PAPERBOY_ATTACHMENT_STORAGE_DRIVER: "local",
    PAPERBOY_ATTACHMENT_STORAGE_PATH: directory,
  });
  try {
    await run();
  } finally {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await rm(directory, { force: true, recursive: true });
  }
}

/** A stand-in for the Workers ForwardableEmailMessage. */
function fakeMessage(raw: string | Uint8Array, to: string, rawSize?: number) {
  const bytes = typeof raw === "string" ? new TextEncoder().encode(raw) : raw;
  let streamRead = false;
  const rejections: string[] = [];
  const message: InboundEmailMessage = {
    get raw() {
      streamRead = true;
      return new Response(bytes as Uint8Array<ArrayBuffer>).body as ReadableStream<Uint8Array>;
    },
    rawSize: rawSize ?? bytes.byteLength,
    setReject: (reason) => {
      rejections.push(reason);
    },
    to,
  };
  return { message, rejections, streamRead: () => streamRead };
}

function mime(to: string, extra: string[] = []) {
  return [
    "From: sender@example.org",
    `To: ${to}`,
    "Subject: Hello",
    `Message-ID: <${crypto.randomUUID()}@example.org>`,
    ...extra,
    "Content-Type: text/plain",
    "",
    "Hello",
  ].join("\r\n");
}

test("oversize mail is rejected before the stream is read", async () => {
  const { message, rejections, streamRead } = fakeMessage(
    mime("a@example.net"),
    "a@example.net",
    MAX_INBOUND_RAW_BYTES + 1,
  );
  await handleInboundEmail(message);
  expect(rejections).toEqual([
    "Message exceeds the PaperBoy inbound size limit.",
  ]);
  expect(streamRead()).toBe(false);
  expect(await local.db.select().from(receivedEmails)).toHaveLength(0);
});

test("unknown recipients are rejected before the stream is read", async () => {
  const { message, rejections, streamRead } = fakeMessage(
    mime("nobody@unowned.example.org"),
    "nobody@unowned.example.org",
  );
  await handleInboundEmail(message);
  expect(rejections).toEqual(["Unknown recipient."]);
  expect(streamRead()).toBe(false);
  expect(await local.db.select().from(receivedEmails)).toHaveLength(0);
});

test("bounces and auto-replies are accepted and dropped", async () => {
  const orgId = await seedOrg(local.db);
  const domain = `${orgId}.example.net`;
  await seedVerifiedDomain(local.db, orgId, domain);
  for (const extra of [
    ["Auto-Submitted: auto-replied"],
    ["X-Failed-Recipients: x@example.org"],
  ]) {
    const { message, rejections } = fakeMessage(
      mime(`in@${domain}`, extra),
      `in@${domain}`,
    );
    await handleInboundEmail(message);
    expect(rejections).toEqual([]);
  }
  expect(await local.db.select().from(receivedEmails)).toHaveLength(0);
});

test("a routed message is stored as live mail and its webhook is dispatched", async () => {
  const orgId = await seedOrg(local.db);
  const domain = `${orgId}.example.net`;
  const domainId = await seedVerifiedDomain(local.db, orgId, domain);
  await local.db.insert(webhookEndpoints).values({
    encryptedSecret: "integration-only-secret-placeholder-32",
    orgId,
    url: "https://hooks.example.com/in",
  });
  const { message, rejections } = fakeMessage(
    mime(`in@${domain}`),
    `IN@${domain}`,
  );
  await handleInboundEmail(message);
  expect(rejections).toEqual([]);
  const rows = await local.db
    .select()
    .from(receivedEmails)
    .where(eq(receivedEmails.orgId, orgId));
  expect(rows).toHaveLength(1);
  expect(rows[0].environment).toBe("live");
  expect(rows[0].domainId).toBe(domainId);
  expect(rows[0].to).toEqual([`in@${domain}`]);
  const [delivery] = await local.db.select().from(webhookDeliveries);
  expect(delivery.receivedEmailId).toBe(rows[0].id);
  expect(sent).toEqual([{ deliveryId: delivery.id, kind: "webhook" }]);
});

test("stream exceeding the size limit is rejected and cancelled even if rawSize is understated", async () => {
  const orgId = await seedOrg(local.db);
  const domain = `${orgId}.example.net`;
  await seedVerifiedDomain(local.db, orgId, domain);
  let cancelled = false;
  let chunksPulled = 0;
  const chunk = new Uint8Array(256 * 1024);
  const rejections: string[] = [];
  const message: InboundEmailMessage = {
    raw: new ReadableStream<Uint8Array>({
      pull(controller) {
        chunksPulled += 1;
        controller.enqueue(chunk);
      },
      cancel() {
        cancelled = true;
      },
    }),
    rawSize: 100, // understated metadata
    setReject: (reason) => rejections.push(reason),
    to: `in@${domain}`,
  };

  await handleInboundEmail(message);
  expect(rejections).toEqual([
    "Message exceeds the PaperBoy inbound size limit.",
  ]);
  expect(cancelled).toBe(true);
  expect(chunksPulled).toBeLessThanOrEqual(10);
  expect(await local.db.select().from(receivedEmails)).toHaveLength(0);
});

test("permanently malformed mail is rejected instead of throwing a 4xx retry", async () => {
  const orgId = await seedOrg(local.db);
  const domain = `${orgId}.example.net`;
  await seedVerifiedDomain(local.db, orgId, domain);
  const { message, rejections } = fakeMessage(
    "To: in@" + domain + "\r\nSubject: No sender\r\n\r\nHi",
    `<in@${domain}>`,
  );

  await handleInboundEmail(message);
  expect(rejections).toEqual([
    "Message could not be accepted as valid RFC 822 mail.",
  ]);
  expect(await local.db.select().from(receivedEmails)).toHaveLength(0);
});

test("angle-bracketed envelope addresses route and slow webhook dispatches flush before return", async () => {
  const orgId = await seedOrg(local.db);
  const domain = `${orgId}.example.net`;
  await seedVerifiedDomain(local.db, orgId, domain);
  await local.db.insert(webhookEndpoints).values({
    encryptedSecret: "integration-only-secret-placeholder-32",
    orgId,
    url: "https://hooks.example.com/slow",
  });
  setJobQueueProducer({
    send: async (body) => {
      await new Promise((resolve) => setTimeout(resolve, 25));
      sent.push(body);
    },
  });

  const { message, rejections } = fakeMessage(
    mime(`in@${domain}`),
    `<IN@${domain}>`,
  );
  await handleInboundEmail(message);
  expect(rejections).toEqual([]);
  // Slow queue dispatch must already have completed before handleInboundEmail resolved.
  expect(sent).toHaveLength(1);
  expect(sent[0]?.kind).toBe("webhook");
});

test("malformed envelope recipient is rejected without querying D1 or reading the stream", async () => {
  let queried = false;
  const originalSelect = local.db.select;
  (local.db as { select: unknown }).select = function (...args: unknown[]) {
    queried = true;
    return (originalSelect as (...a: unknown[]) => unknown).apply(this, args);
  };
  try {
    const { message, rejections, streamRead } = fakeMessage(
      mime("a@example.net"),
      "not-an-address\r\ninjected",
    );
    await handleInboundEmail(message);
    expect(rejections).toEqual(["Unknown recipient."]);
    expect(streamRead()).toBe(false);
    expect(queried).toBe(false);
  } finally {
    (local.db as { select: unknown }).select = originalSelect;
  }
});

test("non-finite or negative rawSize is rejected before touching the lazy raw stream", async () => {
  for (const rawSize of [Number.NaN, Number.POSITIVE_INFINITY, -1]) {
    const { message, rejections, streamRead } = fakeMessage(
      mime("a@example.net"),
      "a@example.net",
      rawSize,
    );
    await handleInboundEmail(message);
    expect(rejections).toEqual([
      "Message exceeds the PaperBoy inbound size limit.",
    ]);
    expect(streamRead()).toBe(false);
  }
});

test("mid-stream read error cancels the inbound reader before propagating", async () => {
  const orgId = await seedOrg(local.db);
  const domain = `${orgId}.example.net`;
  await seedVerifiedDomain(local.db, orgId, domain);
  let cancelled = false;
  let released = false;
  const message: InboundEmailMessage = {
    raw: {
      getReader: () => ({
        cancel: async () => {
          cancelled = true;
        },
        read: async () => {
          throw new Error("transient stream reset");
        },
        releaseLock: () => {
          released = true;
        },
      }),
    } as unknown as ReadableStream<Uint8Array>,
    rawSize: 64,
    setReject: () => {},
    to: `in@${domain}`,
  };

  await expect(handleInboundEmail(message)).rejects.toThrow(
    "transient stream reset",
  );
  expect(cancelled).toBe(true);
  expect(released).toBe(true);
});

test("8-bit mail keeps its charset and binary attachments keep their bytes", async () => {
  const orgId = await seedOrg(local.db);
  const domain = `${orgId}.example.net`;
  await seedVerifiedDomain(local.db, orgId, domain);
  // No byte here is valid UTF-8 on its own.
  const binary = Buffer.from([0xff, 0xd8, 0xfe, 0x80, 0xc3, 0x28]);
  const raw = Buffer.concat([
    Buffer.from(
      [
        "From: sender@example.org",
        `To: in@${domain}`,
        "Subject: Menu",
        "MIME-Version: 1.0",
        'Content-Type: multipart/mixed; boundary="b"',
        "",
        "--b",
        "Content-Type: text/plain; charset=iso-8859-1",
        "Content-Transfer-Encoding: 8bit",
        "",
        "Crème brûlée à 7£",
        "--b",
        "Content-Type: application/octet-stream",
        "Content-Transfer-Encoding: binary",
        'Content-Disposition: attachment; filename="raw.bin"',
        "",
        "",
      ].join("\r\n"),
      "latin1",
    ),
    binary,
    Buffer.from("\r\n--b--\r\n", "latin1"),
  ]);
  await withAttachmentStorage(async () => {
    const { message, rejections } = fakeMessage(raw, `in@${domain}`);
    await handleInboundEmail(message);
    expect(rejections).toEqual([]);
    const [email] = await local.db.select().from(receivedEmails);
    expect(email.textBody?.trim()).toBe("Crème brûlée à 7£");
    const [attachment] = await local.db.select().from(receivedEmailAttachments);
    expect(attachment.contentSha256).toBe(
      createHash("sha256").update(binary).digest("hex"),
    );
  });
});

test("a database fault while finding the owner asks for a retry instead of bouncing", async () => {
  const orgId = await seedOrg(local.db);
  const domain = `${orgId}.example.net`;
  await seedVerifiedDomain(local.db, orgId, domain);
  const batch = local.db.batch;
  local.db.batch = (async () => {
    throw new Error("D1_ERROR: Network connection lost.");
  }) as unknown as typeof batch;

  const failed = fakeMessage(mime(`in@${domain}`), `in@${domain}`);
  await expect(handleInboundEmail(failed.message)).rejects.toThrow(
    "Network connection lost",
  );
  expect(failed.rejections).toEqual([]);

  // The retry is delivered once the fault clears.
  local.db.batch = batch;
  const retried = fakeMessage(mime(`in@${domain}`), `in@${domain}`);
  await handleInboundEmail(retried.message);
  expect(retried.rejections).toEqual([]);
  expect(await local.db.select().from(receivedEmails)).toHaveLength(1);
});

test("ordinary mail that breaks the rules for sending is stored, not bounced", async () => {
  const orgId = await seedOrg(local.db);
  const domain = `${orgId}.example.net`;
  await seedVerifiedDomain(local.db, orgId, domain);
  const recipient = `reply+ticket@${domain}`;
  const plain = { From: "Ann <ann@example.org>", Subject: "Hello", To: recipient };
  const samples: [headers: Record<string, string>, body: string, stored: object][] = [
    [
      { ...plain, From: '"Doe, Jane" <jane@example.org>', To: `"Desk, Help" <${recipient}>` },
      "Hi",
      { from: '"Doe, Jane" <jane@example.org>', to: [`"Desk, Help" <${recipient}>`] },
    ],
    [
      { ...plain, From: "=?utf-8?Q?=22Z=22_Doe=2C_Zo=C3=AB?= <zoe@example.org>" },
      "Hi",
      { from: '"\\"Z\\" Doe, Zoë" <zoe@example.org>' },
    ],
    [{ ...plain, From: '"Bot <no-reply>" <bot@example.org>' }, "Hi", { from: "Bot no-reply <bot@example.org>" }],
    [{ ...plain, From: "ann.@docomo.example.jp" }, "Hi", { from: "ann.@docomo.example.jp" }],
    [{ ...plain, From: "Zoë <zoë@my_host.example.org>" }, "Hi", { from: "Zoë <zoë@my_host.example.org>" }],
    [{ ...plain, Subject: "" }, "Hi", { subject: "" }],
    [{ From: plain.From, To: recipient }, "Hi", { subject: "" }],
    [{ ...plain, Subject: "=?utf-8?Q?One=0ATwo?=" }, "Hi", { subject: "One Two" }],
    [plain, "", { html: null, text: "" }],
    [{ ...plain, "Content-Type": "text/html" }, "<p>Hi</p>", { html: "<p>Hi</p>", text: null }],
    [
      {
        ...plain,
        "Content-Disposition": 'attachment; filename="scan.pdf"',
        "Content-Transfer-Encoding": "base64",
        "Content-Type": "application/pdf",
      },
      "JVBERi0=",
      { html: null, text: "" },
    ],
    [{ ...plain, To: "undisclosed-recipients:;" }, "Hi", { bcc: [], to: [recipient] }],
    [{ From: plain.From, Subject: "Hello" }, "Hi", { bcc: [], to: [recipient] }],
  ];
  const receive = async ([headers, body, stored]: (typeof samples)[number]) => {
    const messageId = crypto.randomUUID();
    const raw = [
      ...Object.entries({ ...headers, "Message-ID": `<${messageId}>` }).map(
        ([name, value]) => `${name}: ${value}`,
      ),
      "",
      body,
    ].join("\r\n");
    const { message, rejections } = fakeMessage(raw, recipient);
    await handleInboundEmail(message);
    expect(rejections, raw).toEqual([]);
    const [row] = await local.db
      .select()
      .from(receivedEmails)
      .where(eq(receivedEmails.rfc822MessageId, messageId));
    expect({ ...row, text: row?.textBody }, raw).toMatchObject(stored);
  };
  await withAttachmentStorage(async () => {
    for (const sample of samples) await receive(sample);
  });
  expect(await local.db.select().from(receivedEmailAttachments)).toHaveLength(1);
});

test("a subject alone never discards mail that a person wrote", async () => {
  const orgId = await seedOrg(local.db);
  const domain = `${orgId}.example.net`;
  await seedVerifiedDomain(local.db, orgId, domain);
  const people = [
    "My parcel was returned to sender",
    "Re: Delivery failure on order 1043",
    "Vacation rental enquiry",
    "Undeliverable address on my invoice",
    "OOO and need an extension",
    "Failure notice from the council",
    "Question about returned mail charges",
    "Out of office next week, can someone else help?",
  ];
  for (const subject of people) {
    const raw = mime(`help@${domain}`).replace("Subject: Hello", `Subject: ${subject}`);
    await handleInboundEmail(fakeMessage(raw, `help@${domain}`).message);
  }
  const stored = await local.db.select().from(receivedEmails);
  expect(stored.map(({ subject }) => subject).sort()).toEqual(people.toSorted());
});

test("the API and webhook give the bare address of any stored mailbox", () => {
  for (const [stored, address] of [
    ["ann@example.org", "ann@example.org"],
    ['"Doe, Jane" <jane@example.org>', "jane@example.org"],
    ["Zoë <zoë@my_host.example.org>", "zoë@my_host.example.org"],
    ["ann.@docomo.example.jp", "ann.@docomo.example.jp"],
  ]) {
    expect(mailboxAddress(stored)).toBe(address);
  }
});

test("mail that repeats a Message-ID is kept if only its file is another", async () => {
  await withAttachmentStorage(async () => {
    const orgId = await seedOrg(local.db);
    const name = "scans.example.net";
    await seedVerifiedDomain(local.db, orgId, name);
    const to = `scans@${name}`;
    const scan = async (file: string, received = "") => {
      const { message, rejections } = fakeMessage(
        [
          ...(received ? [`Received: from ${received}`] : []),
          "From: scanner@example.org",
          `To: ${to}`,
          "Subject: Scan",
          "Message-ID: <always-the-same@scanner.example.org>",
          'Content-Type: multipart/mixed; boundary="b"',
          "",
          "--b",
          "Content-Type: text/plain",
          "",
          "Your scan is attached.",
          "--b",
          `Content-Type: application/pdf; name="${file}.pdf"`,
          "Content-Disposition: attachment",
          "",
          file,
          "--b--",
        ].join("\r\n"),
        to,
      );
      await handleInboundEmail(message);
      expect(rejections).toEqual([]);
    };
    await scan("one");
    await scan("two");
    // The same email over another route is still the same email.
    await scan("one", "relay.example.org");
    await scan("two", "relay.example.org");
    const files = await local.db.select({ filename: receivedEmailAttachments.filename }).from(receivedEmailAttachments);
    expect(files.map(({ filename }) => filename).sort()).toEqual(["one.pdf", "two.pdf"]);
    expect(await local.db.select().from(receivedEmails)).toHaveLength(2);
  });
});

test("people in an address group are recipients like any other", async () => {
  const orgId = await seedOrg(local.db);
  const name = "team.example.net";
  await seedVerifiedDomain(local.db, orgId, name);
  const to = `ann@${name}`;
  const { message } = fakeMessage(
    [
      "From: sender@example.org",
      `To: Team: ${to}, Bo <bo@${name}>;`,
      `Cc: Board: cy@${name};, di@${name}, Nobody:;`,
      "Subject: Hello",
      "",
      "Hello",
    ].join("\r\n"),
    to,
  );
  await handleInboundEmail(message);
  const [stored] = await local.db.select().from(receivedEmails);
  expect(stored).toMatchObject({ cc: [`cy@${name}`, `di@${name}`], to: [to, `Bo <bo@${name}>`] });
});
