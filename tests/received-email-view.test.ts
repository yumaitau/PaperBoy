import { expect, test } from "bun:test";
import type { ReceivedEmailAttachmentRecord } from "../src/lib/inbound";
import {
  MAX_INLINE_PICTURE_BYTES,
  receivedHref,
  withInlinePictures,
} from "../src/lib/received-email-view";

const PNG = Buffer.from("89504e470d0a1a0a", "hex");
const picture = (id: string, more: Partial<ReceivedEmailAttachmentRecord> = {}) => ({
  byteSize: PNG.length,
  contentId: `${id}@mail`,
  contentType: "image/png",
  createdAt: new Date(),
  filename: `${id}.png`,
  id,
  receivedEmailId: "email",
  ...more,
});
const data = `data:image/png;base64,${PNG.toString("base64")}`;

test("pictures that came with an email appear where it refers to them", async () => {
  const read: string[] = [];
  const html = await withInlinePictures({
    attachments: [picture("logo"), picture("photo"), picture("unused")],
    html: '<img src="cid:logo@mail"><div style="background:url(cid:photo%40mail)">cid:logo@mail</div>',
    read: async (id) => (read.push(id), PNG),
  });
  expect(html).toBe(
    `<img src="${data}"><div style="background:url(${data})">cid:logo@mail</div>`,
  );
  expect(read.sort()).toEqual(["logo", "photo"]);
});

test("anything that is not a small, readable picture stays an attachment", async () => {
  const html = '<img src="cid:a@mail"><img src="cid:b@mail"><img src="cid:c@mail"><img src="cid:d@mail">';
  const shown = await withInlinePictures({
    attachments: [
      picture("a", { contentType: "image/svg+xml" }),
      picture("b", { contentType: "text/html" }),
      picture("c", { byteSize: MAX_INLINE_PICTURE_BYTES + 1 }),
      picture("d"),
    ],
    html,
    read: async () => {
      throw new Error("storage is down");
    },
  });
  expect(shown).not.toContain("data:");
  expect(await withInlinePictures({ attachments: [], html, read: async () => PNG })).toBe(html);
});

test("many pictures share one limit", async () => {
  const half = MAX_INLINE_PICTURE_BYTES / 2;
  const shown = await withInlinePictures({
    attachments: ["a", "b", "c"].map((id) => picture(id, { byteSize: half })),
    html: '<img src="cid:a@mail"><img src="cid:b@mail"><img src="cid:c@mail">',
    read: async () => PNG,
  });
  expect(shown.split("data:image/png")).toHaveLength(3);
});

test("of two pictures with one ID, the one that fits is shown", async () => {
  const shown = await withInlinePictures({
    attachments: [
      picture("logo"),
      picture("banner", { byteSize: MAX_INLINE_PICTURE_BYTES / 2 }),
      picture("logo", { byteSize: MAX_INLINE_PICTURE_BYTES * 0.75, id: "large" }),
    ],
    html: '<img src="cid:logo@mail"><img src="cid:banner@mail">',
    read: async () => PNG,
  });
  expect(shown).toBe(`<img src="${data}"><img src="${data}">`);

  // If both fit, only the first is read, and the other takes no room.
  const read: string[] = [];
  await withInlinePictures({
    attachments: [
      picture("logo", { byteSize: MAX_INLINE_PICTURE_BYTES / 2 }),
      picture("logo", { byteSize: MAX_INLINE_PICTURE_BYTES / 2, id: "again" }),
      picture("banner"),
    ],
    html: '<img src="cid:logo@mail"><img src="cid:banner@mail">',
    read: async (id) => (read.push(id), PNG),
  });
  expect(read.toSorted()).toEqual(["banner", "logo"]);
});

test("a picture that is only attached takes no room from one in the text", async () => {
  const shown = await withInlinePictures({
    attachments: [picture("photo", { byteSize: MAX_INLINE_PICTURE_BYTES }), picture("logo")],
    html: '<img src="cid:logo@mail">',
    read: async () => PNG,
  });
  expect(shown).toBe(`<img src="${data}">`);
});

test("moving between the list and a message keeps the search and page", () => {
  expect(receivedHref({})).toBe("/app/received");
  expect(receivedHref({ page: 1, search: null })).toBe("/app/received");
  expect(receivedHref({ emailId: "1", page: 3, search: "HP 20&1" })).toBe(
    "/app/received/1?q=HP+20%261&page=3",
  );
  expect(receivedHref({ emailId: "1", pictures: "shown" })).toBe("/app/received/1?pictures=shown");
});
