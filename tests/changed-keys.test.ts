/** Mail that went out under a key must go on working after the key is changed. */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { createClickTrackingSignature, verifyClickTrackingSignature } from "../src/lib/click-tracking-core";
import { createOpenTrackingSignature, verifyOpenTrackingSignature } from "../src/lib/open-tracking-core";
import { parseSigningKeys } from "../src/lib/signing-keys";
import { createUnsubscribeToken, readUnsubscribeToken } from "../src/lib/unsubscribe-core";

const [OLD, NEW, OTHER] = [1, 2, 3].map((byte) => Buffer.alloc(32, byte).toString("base64"));
const NAMES = ["PAPERBOY_OPEN_TRACKING_SIGNING_KEY", "PAPERBOY_UNSUBSCRIBE_SIGNING_KEY"];
const original = NAMES.map((name) => [name, process.env[name]] as const);
const use = (keys: string) => NAMES.forEach((name) => (process.env[name] = keys));
beforeEach(() => use(OLD));
afterEach(() => {
  for (const [name, value] of original) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

const messageId = crypto.randomUUID();
const targetUrl = "https://shop.example.com/invoice";
const contact = { contactId: crypto.randomUUID(), email: "ann@example.net", orgId: crypto.randomUUID() };

/** Everything in an email that is signed, under the key in use now. */
function mail() {
  const click = createClickTrackingSignature({ messageId, targetUrl });
  const open = createOpenTrackingSignature({ messageId });
  const optOut = createUnsubscribeToken(contact);
  const key = Buffer.from(process.env[NAMES[1]]!.split(",")[0], "base64");
  const payload = Buffer.from(JSON.stringify({ contact_id: contact.contactId, v: 1 })).toString("base64url");
  const mark = createHmac("sha256", key).update(`paperboy:unsubscribe:v1.${payload}`).digest("base64url");
  return () => ({
    click: verifyClickTrackingSignature({ messageId, signature: click, targetUrl }),
    open: verifyOpenTrackingSignature({ messageId, signature: open }),
    optOut: readUnsubscribeToken({ token: optOut })?.mailed?.email === contact.email,
    optOutFromVersion1: readUnsubscribeToken({ token: `pbunsub_v1.${payload}.${mark}` })?.contactId === contact.contactId,
  });
}
const all = (works: boolean) => ({ click: works, open: works, optOut: works, optOutFromVersion1: works });

test("links under an earlier key work while it is still listed", () => {
  const before = mail();
  expect(before()).toEqual(all(true));
  use(`${NEW},${OLD}`);
  expect(before()).toEqual(all(true));
  use(`${OTHER}, ${NEW}, ${OLD}`);
  expect(before()).toEqual(all(true));
  use(NEW);
  expect(before()).toEqual(all(false));
});

test("new links are under the first key", () => {
  use(`${NEW},${OLD}`);
  const after = mail();
  use(NEW);
  expect(after()).toEqual(all(true));
  use(OLD);
  expect(after()).toEqual(all(false));
});

test("a list with anything in it that is not a key is refused whole", () => {
  expect(parseSigningKeys(`${NEW},${OLD}`)).toHaveLength(2);
  expect(parseSigningKeys(Buffer.alloc(32, 255).toString("base64url"))).toHaveLength(1);
  for (const raw of [
    undefined,
    "",
    ",",
    `${NEW},`,
    `,${NEW}`,
    `${NEW},short`,
    `${NEW} ${OLD}`,
    Buffer.alloc(16, 1).toString("base64"),
    Array(6).fill(NEW).join(","),
  ]) {
    expect(parseSigningKeys(raw), String(raw)).toBeNull();
  }
  use(`${NEW},short`);
  expect(() => createUnsubscribeToken(contact)).toThrow("unsubscribe signing is unavailable");
  expect(() => createOpenTrackingSignature({ messageId })).toThrow("open tracking is unavailable");
});
