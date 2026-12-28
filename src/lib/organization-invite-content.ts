type TaggedMessage = { tags: readonly { name: string; value: string }[] };

export function isOrganizationInviteMessage(message: TaggedMessage): boolean {
  return message.tags.some((tag) => tag.name === "organization_invite" && tag.value === "1");
}

/** Invitation credentials belong only in delivery, never in message previews. */
export function publicMessageContent(message: TaggedMessage & {
  html: string | null;
  text: string | null;
}): { html: string | null; text: string | null } {
  if (!isOrganizationInviteMessage(message)) return { html: message.html, text: message.text };
  return { html: null, text: "Invitation links are only available in the recipient's email." };
}

/**
 * Hide links to this PaperBoy's own invitations in mail that it receives. An
 * address on one of its domains can be invited, and everybody who may read the
 * organization's received mail could then join in that person's place.
 */
export function withoutInvitationLinks<Text extends string | null>(
  text: Text,
  publicUrl = process.env.PAPERBOY_PUBLIC_URL ?? process.env.BETTER_AUTH_URL,
): Text {
  if (!text || !publicUrl || !URL.canParse(publicUrl)) return text;
  const start = `${new URL(publicUrl).origin}/invite/`.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return text.replace(
    new RegExp(`(${start})[0-9a-f-]{36}`, "gi"),
    "$1hidden-by-paperboy",
  ) as Text;
}
