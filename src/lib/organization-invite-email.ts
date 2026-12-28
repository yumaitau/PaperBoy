import { organizationInvitePath } from "@/lib/organization-invite-access";

export class OrganizationInviteEmailError extends Error {
  readonly code: "ACCEPT_URL_UNAVAILABLE" | "SENDER_UNAVAILABLE";

  constructor(code: "ACCEPT_URL_UNAVAILABLE" | "SENDER_UNAVAILABLE") {
    super(code);
    this.name = "OrganizationInviteEmailError";
    this.code = code;
  }
}

export function organizationInviteAcceptUrl(
  invitationToken: string,
  raw = process.env.PAPERBOY_PUBLIC_URL ?? process.env.BETTER_AUTH_URL,
): string {
  if (!raw || raw !== raw.trim() || /[\u0000-\u001f\u007f]/.test(raw)) {
    throw new OrganizationInviteEmailError("ACCEPT_URL_UNAVAILABLE");
  }

  try {
    const base = new URL(raw);
    const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(
      base.hostname.toLowerCase(),
    );
    const insecureLoopback =
      base.protocol === "http:" &&
      loopback &&
      process.env.NODE_ENV !== "production";
    if (
      (base.protocol !== "https:" && !insecureLoopback) ||
      base.username ||
      base.password ||
      base.search ||
      base.hash
    ) {
      throw new OrganizationInviteEmailError("ACCEPT_URL_UNAVAILABLE");
    }
    return new URL(organizationInvitePath(invitationToken), base.origin).href;
  } catch (error) {
    if (error instanceof OrganizationInviteEmailError) throw error;
    throw new OrganizationInviteEmailError("ACCEPT_URL_UNAVAILABLE");
  }
}

export function selectInviteSendingDomain(
  readyDomains: readonly string[],
  recipientEmail: string,
): string | null {
  if (readyDomains.length === 0) return null;
  const atIndex = recipientEmail.lastIndexOf("@");
  const recipientDomain =
    atIndex >= 0 ? recipientEmail.slice(atIndex + 1).toLowerCase() : undefined;
  return (
    readyDomains.find((domain) => domain === recipientDomain) ??
    readyDomains[0] ??
    null
  );
}

export function organizationInviteFromAddress(domain: string): string {
  return `PaperBoy <invites@${domain}>`;
}

export function organizationInviteMessage(input: {
  acceptUrl: string;
  from: string;
  invitationId: string;
  orgName: string;
  role: string;
  to: string;
}) {
  const subject = `You're invited to ${input.orgName}`;
  const text = [
    `You've been invited to join ${input.orgName} on PaperBoy as ${input.role}.`,
    "",
    "Open this link with this email address to accept the invitation:",
    input.acceptUrl,
    "",
    "If you do not have a PaperBoy account yet, create one from that link with this same address.",
    "",
    "The link works for 30 days.",
  ].join("\n");

  return {
    from: input.from,
    html: `<p>You've been invited to join <strong>${escapeHtml(input.orgName)}</strong> on PaperBoy as ${escapeHtml(input.role)}.</p><p><a href="${escapeHtml(input.acceptUrl)}">Accept the invitation</a> with this email address.</p><p>If you do not have a PaperBoy account yet, create one from that link with this same address.</p><p>The link works for 30 days.</p>`,
    subject,
    tags: [
      { name: "invitation_id", value: input.invitationId },
      { name: "organization_invite", value: "1" },
    ],
    text,
    to: input.to,
  };
}

export async function queueOrganizationInviteEmail(
  input: {
    actorUserId: string;
    email: string;
    invitationId: string;
    invitationToken: string;
    orgId: string;
    orgName: string;
    role: string;
  },
  dependencies: {
    acceptUrl: (invitationToken: string) => string;
    queue: (value: {
      payload: ReturnType<typeof organizationInviteMessage>;
      principal: {
        actorUserId: string;
        apiKeyId: null;
        environment: "live";
        orgId: string;
        scopes: null;
      };
    }) => Promise<{ id: string }>;
    readyDomains: () => Promise<readonly string[]>;
  },
): Promise<{ id: string }> {
  const domain = selectInviteSendingDomain(
    await dependencies.readyDomains(),
    input.email,
  );
  if (!domain) {
    throw new OrganizationInviteEmailError("SENDER_UNAVAILABLE");
  }

  return dependencies.queue({
    payload: organizationInviteMessage({
      acceptUrl: dependencies.acceptUrl(input.invitationToken),
      from: organizationInviteFromAddress(domain),
      invitationId: input.invitationId,
      orgName: input.orgName,
      role: input.role,
      to: input.email,
    }),
    principal: {
      actorUserId: input.actorUserId,
      apiKeyId: null,
      environment: "live",
      orgId: input.orgId,
      scopes: null,
    },
  });
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}
