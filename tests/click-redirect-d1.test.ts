import "./support/d1-test-env";
import { randomBytes, randomUUID } from "node:crypto";
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { eq } from "drizzle-orm";
import { GET } from "../src/app/c/[messageId]/[signature]/route";
import { installTestDatabase, type LocalDatabase } from "../src/db/local";
import { events, messages } from "../src/db/schema";
import { createClickTrackingUrl } from "../src/lib/click-tracking-core";
import { seedOrg } from "./helpers/d1-seed";

const TARGET = "https://shop.example/p?id=1&currency=AUD";
let local: LocalDatabase;
const previous = { ...process.env };

beforeEach(() => {
  process.env.PAPERBOY_PUBLIC_URL = "https://paperboy.example.com";
  process.env.PAPERBOY_OPEN_TRACKING_SIGNING_KEY = randomBytes(32).toString("base64");
  local = installTestDatabase();
});
afterEach(() => {
  local.close();
  process.env = { ...previous };
});

function follow(link: string): Promise<Response> {
  const [, , messageId, signature] = new URL(link).pathname.split("/");
  return GET(new Request(link), { params: Promise.resolve({ messageId, signature }) });
}

async function trackedLink(): Promise<{ link: string; messageId: string }> {
  const messageId = randomUUID();
  await local.db.insert(messages).values({
    clickTrackingEnabled: true,
    deliveryMode: "test-sink",
    environment: "test",
    from: "shop@example.com",
    id: messageId,
    orgId: await seedOrg(local.db),
    outboundProvider: "test-sink",
    sentAt: new Date(),
    status: "sent",
    subject: "Your order",
    textBody: "Hi",
    to: ["reader@example.net"],
  });
  return { link: createClickTrackingUrl({ messageId, targetUrl: TARGET }), messageId };
}

test("a signed link records the click and sends the reader on", async () => {
  const { link, messageId } = await trackedLink();
  const response = await follow(link);
  expect(response.status).toBe(302);
  expect(response.headers.get("location")).toBe(TARGET);
  const rows = await local.db.select().from(events).where(eq(events.messageId, messageId));
  expect(rows.filter((row) => row.type === "clicked").map((row) => row.data)).toEqual([{ url: TARGET }]);
});

test("a signed link still works when the click cannot be recorded", async () => {
  const deleted = createClickTrackingUrl({ messageId: randomUUID(), targetUrl: TARGET });
  expect((await follow(deleted)).headers.get("location")).toBe(TARGET);

  const { link } = await trackedLink();
  local.close();
  const logged = spyOn(console, "error").mockImplementation(() => undefined);
  try {
    expect((await follow(link)).headers.get("location")).toBe(TARGET);
    expect(logged).toHaveBeenCalledWith("PaperBoy could not record a click.");
  } finally {
    logged.mockRestore();
    local = installTestDatabase();
  }
});

test("a link PaperBoy did not sign goes nowhere", async () => {
  const { link } = await trackedLink();
  const changed = new URL(link);
  changed.searchParams.set("u", "https://phishing.example/");
  const response = await follow(changed.href);
  expect(response.status).toBe(404);
  expect(response.headers.get("location")).toBeNull();
});
