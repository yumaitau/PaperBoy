import { answer, signInAs, signUp, type ConsoleUser } from "./support/console";
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import type { LocalDatabase } from "../src/db/local";
import { messages, orgMembers, receivedEmailAttachments, users } from "../src/db/schema";
import { receiveInboundEmail } from "../src/lib/inbound";
import { installD1TestDatabase } from "./d1-test-helpers";

/** Files that signed-in people download. Each address can be opened by anyone who has it. */
setDefaultTimeout(60_000);
const APP = new URL("../src/app/", import.meta.url);
const FORMULA = '=HYPERLINK("https://evil.example","Refund")';
const CONTENT = "%PDF-1.4 a customer's invoice";

const directory = mkdtempSync(join(tmpdir(), "paperboy-downloads-"));
const previous = {
  driver: process.env.PAPERBOY_ATTACHMENT_STORAGE_DRIVER,
  path: process.env.PAPERBOY_ATTACHMENT_STORAGE_PATH,
};
let local: LocalDatabase;
let owner: ConsoleUser;
let member: ConsoleUser;
let stranger: ConsoleUser;
let files: Record<string, Record<string, string>>;

beforeAll(async () => {
  process.env.PAPERBOY_ATTACHMENT_STORAGE_DRIVER = "local";
  process.env.PAPERBOY_ATTACHMENT_STORAGE_PATH = directory;
  local = installD1TestDatabase();
  const { db } = local;
  owner = await signUp("Owner");
  member = await signUp("Member");
  stranger = await signUp("Stranger");
  const { orgId } = owner;
  await db.insert(orgMembers).values({ orgId, role: "member", userId: member.id });
  await db.update(users).set({ activeOrgId: orgId }).where(eq(users.id, member.id));

  const [message] = await db
    .insert(messages)
    .values({
      environment: "live",
      from: "shop@example.org",
      orgId,
      sentAt: new Date(),
      status: "sent",
      subject: FORMULA,
      textBody: "Your refund",
      to: ["reader@example.net"],
    })
    .returning();
  const mail = [
    "From: ann@example.net", "To: help@example.org", "Subject: Reply", "MIME-Version: 1.0",
    "Content-Type: multipart/mixed; boundary=b", "", "--b", "Content-Type: text/plain", "", "Attached.",
    "--b", "Content-Type: text/html", "Content-Transfer-Encoding: base64",
    "Content-Disposition: attachment; filename*=UTF-8''in%22voice%0D%0A.html", "",
    Buffer.from(CONTENT).toString("base64"), "--b--", "",
  ].join("\r\n");
  await receiveInboundEmail({
    payload: { email: mail },
    principal: { environment: "test", orgId },
  });
  const [attachment] = await db.select().from(receivedEmailAttachments);
  files = {
    "app/logs/[messageId]/mime/route.ts": { messageId: message!.id },
    "app/overview/export/route.ts": {},
    "app/received/[emailId]/attachments/[attachmentId]/route.ts": {
      attachmentId: attachment!.id,
      emailId: attachment!.receivedEmailId,
    },
  };
});
afterAll(() => {
  signInAs(null);
  local.close();
  rmSync(directory, { force: true, recursive: true });
  for (const [name, value] of [
    ["PAPERBOY_ATTACHMENT_STORAGE_DRIVER", previous.driver],
    ["PAPERBOY_ATTACHMENT_STORAGE_PATH", previous.path],
  ] as const) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

/** The status and text of every file for one person, or where they were sent instead. */
async function download(user: ConsoleUser | null) {
  signInAs(user);
  const replies: { headers: Headers; status: number | string; text: string }[] = [];
  for (const [file, params] of Object.entries(files)) {
    const { GET } = (await import(new URL(file, APP).pathname)) as {
      GET: (request: Request, context: object) => Promise<Response>;
    };
    let response = new Response();
    const elsewhere = await answer(async () => {
      response = await GET(new Request("https://paperboy.test/download"), {
        params: Promise.resolve(params),
      });
    });
    replies.push({
      headers: response.headers,
      status: elsewhere === "nothing" ? response.status : elsewhere,
      text: await response.text(),
    });
  }
  return replies;
}

test("every signed-in download is covered here", () => {
  const found = (readdirSync(APP, { recursive: true }) as string[]).filter(
    (file) => file.endsWith("route.ts") && readFileSync(new URL(file, APP), "utf8").includes("@/lib/session"),
  );
  expect(found.sort()).toEqual(Object.keys(files));
});

test("the owner gets each file, safely labelled and never kept by the browser", async () => {
  const [mime, overview, attachment] = await download(owner);
  expect(mime!.text).toContain("Your refund");
  // A sender chooses the subject, so it must not run when the file is opened.
  expect(overview!.text).toContain(`"'${FORMULA.replaceAll('"', '""')}"`);
  expect(attachment!.text).toBe(CONTENT);
  for (const { headers, status } of [mime!, overview!, attachment!]) {
    expect(status).toBe(200);
    expect(headers.get("cache-control")).toBe("private, no-store");
    expect(headers.get("content-disposition")).toMatch(/^attachment; filename="[^"\r\n]+"/);
    expect(headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");
    expect(headers.get("x-content-type-options")).toBe("nosniff");
  }
});

test("a member may not take an original email", async () => {
  expect((await download(member)).map(({ status }) => status)).toEqual([403, 200, 200]);
});

test("another organisation finds nothing", async () => {
  const replies = await download(stranger);
  expect(replies.map(({ status }) => status)).toEqual([404, 200, 404]);
  expect(replies.map(({ text }) => text).join()).not.toMatch(/HYPERLINK|refund|invoice|reader@/i);
});

test("somebody who is signed out is asked to sign in", async () => {
  for (const { status, text } of await download(null)) {
    expect(status).toStartWith("/sign-in");
    expect(text).toBe("");
  }
});
