import "./support/d1-test-env";
import { afterEach, beforeEach, expect, test } from "bun:test";
import type { LocalDatabase } from "../src/db/local";
import { messages } from "../src/db/schema";
import { getSharedEmail, shareEmail } from "../src/lib/message-sharing";
import { createUnsubscribeToken, readUnsubscribeToken } from "../src/lib/unsubscribe-core";
import { installD1TestDatabase } from "./d1-test-helpers";
import { seedMember, seedOrg } from "./helpers/d1-seed";

const environment = {
  PAPERBOY_PUBLIC_URL: "https://paperboy.example.com",
  PAPERBOY_SHARE_SIGNING_KEY: Buffer.alloc(32, 6).toString("base64"),
  PAPERBOY_UNSUBSCRIBE_SIGNING_KEY: Buffer.alloc(32, 7).toString("base64"),
};
const original = Object.keys(environment).map((name) => [name, process.env[name]] as const);
let local: LocalDatabase;
beforeEach(() => {
  Object.assign(process.env, environment);
  local = installD1TestDatabase();
});
afterEach(() => {
  local.close();
  for (const [name, value] of original) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

test("whoever is shown an email cannot opt out its recipient", async () => {
  const orgId = await seedOrg(local.db);
  const actorUserId = await seedMember(local.db, [orgId], undefined, "owner");
  const token = createUnsubscribeToken({ contactId: crypto.randomUUID(), email: "ann@example.net", orgId });
  const link = `https://paperboy.example.com/unsubscribe?token=${encodeURIComponent(token)}`;
  const [message] = await local.db
    .insert(messages)
    .values({
      environment: "live",
      from: "news@example.com",
      html: `<p>News</p><a href="${link}">Unsubscribe</a>`,
      orgId,
      subject: "News",
      textBody: `News\n\n${link}`,
      to: ["ann@example.net"],
    })
    .returning();
  const { url } = await shareEmail({ actorUserId, environment: "live", messageId: message!.id, orgId });
  const shared = await getSharedEmail({ token: url.split("/share/")[1]! });

  expect(readUnsubscribeToken({ token })).toBeTruthy();
  const hidden = "https://paperboy.example.com/unsubscribe?token=hidden-by-paperboy";
  expect(shared.html).toBe(`<p>News</p><a href="${hidden}">Unsubscribe</a>`);
  expect(shared.text).toBe(`News\n\n${hidden}`);
});
