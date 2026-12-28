import { randomUUID } from "node:crypto";
import type { ReceivedEmailAttachmentRecord } from "@/lib/inbound";
import { rewriteMimeCidReferences } from "@/lib/mime-content-ids";

/** An address under Received that keeps the search and page of the list. */
export function receivedHref(place: {
  emailId?: string;
  page?: number;
  pictures?: "shown";
  search?: string | null;
}): string {
  const query = new URLSearchParams({
    ...(place.search ? { q: place.search } : {}),
    ...(place.page && place.page > 1 ? { page: String(place.page) } : {}),
    ...(place.pictures ? { pictures: place.pictures } : {}),
  }).toString();
  const path = place.emailId ? `/app/received/${place.emailId}` : "/app/received";
  return query ? `${path}?${query}` : path;
}

/** Pictures a browser draws without running anything. */
const PICTURE_TYPES = new Set(["image/gif", "image/jpeg", "image/png", "image/webp"]);
/** They become part of the page, so only as much as a page should carry. */
export const MAX_INLINE_PICTURE_BYTES = 1024 * 1024;

/**
 * An email's HTML with the pictures that came inside it put in place. One that
 * is too large or cannot be read is left out; it is still in the attachments.
 */
export async function withInlinePictures(input: {
  attachments: readonly ReceivedEmailAttachmentRecord[];
  html: string;
  read: (attachmentId: string) => Promise<Uint8Array>;
}): Promise<string> {
  if (!/cid:/i.test(input.html)) return input.html;
  // Pictures with the same ID share a token, so that whichever fits is shown.
  const tokens = new Map<string, string>();
  const candidates = input.attachments.flatMap(({ byteSize, contentId, contentType, id }) => {
    const type = contentType.split(";")[0].trim().toLowerCase();
    if (!contentId || !PICTURE_TYPES.has(type) || byteSize > MAX_INLINE_PICTURE_BYTES) return [];
    const token = tokens.get(contentId) ?? randomUUID();
    tokens.set(contentId, token);
    return [{ byteSize, contentId, id, token, type }];
  });
  // To tokens that cannot occur in the message, and from those to the pictures.
  const withTokens = (pictures: typeof candidates) =>
    rewriteMimeCidReferences(
      input.html,
      new Map(pictures.map(({ contentId, token }) => [contentId, token])),
    );

  // Some mail programs give every attachment an ID. Only those in use take up room.
  const used = withTokens(candidates);
  let room = MAX_INLINE_PICTURE_BYTES;
  const placed = new Set<string>();
  const pictures = candidates.filter(({ byteSize, token }) => {
    if (byteSize > room || placed.has(token) || !used.includes(`cid:${token}`)) return false;
    room -= byteSize;
    placed.add(token);
    return true;
  });
  if (pictures.length === 0) return input.html;
  let html = withTokens(pictures);
  await Promise.all(
    pictures.map(async ({ id, token, type }) => {
      if (!html.includes(`cid:${token}`)) return;
      const bytes = await input.read(id).catch(() => null);
      if (!bytes) return;
      const data = Buffer.from(bytes).toString("base64");
      html = html.replaceAll(`cid:${token}`, `data:${type};base64,${data}`);
    }),
  );
  return html;
}
