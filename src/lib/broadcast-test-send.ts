import { sameLines } from "@/lib/broadcast-core";
import { renderTemplate } from "@/lib/template-core";

export type BroadcastTestSendState = {
  error: string | null;
  queuedId: string | null;
};

type BroadcastTestSnapshot = {
  from: string;
  id: string;
  templateHtml: string | null;
  templateRequiredVariables: readonly string[];
  templateSubject: string;
  templateText: string | null;
};

type BroadcastTestQueue = (input: {
  allowAttachments?: boolean;
  enforceActorSendPermission?: boolean;
  payload: unknown;
  principal: {
    actorUserId: string;
    apiKeyId: null;
    environment: "live";
    orgId: string;
    scopes: null;
  };
}) => Promise<{ id: string }>;

function optionalOverride(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  return value.trim().length > 0 ? value : undefined;
}

/** The same as a recipient gets, so that a test shows what will be blank. */
function broadcastTestTemplateData(to: string): Record<string, unknown> {
  return {
    contact: { email: to, name: to },
    email: to,
    name: to,
    unsubscribe_url: "https://paperboy.example/unsubscribe?broadcast_test=1",
  };
}

export async function queueBroadcastTestEmail(
  input: {
    actorUserId: string;
    broadcastId: string;
    from?: unknown;
    html?: unknown;
    orgId: string;
    subject?: unknown;
    text?: unknown;
    to: unknown;
  },
  dependencies: {
    authorize: (value: {
      actorUserId: string;
      orgId: string;
    }) => Promise<void>;
    loadBroadcast: (value: {
      actorUserId: string | null;
      broadcastId: string;
      orgId: string;
    }) => Promise<BroadcastTestSnapshot>;
    queue: BroadcastTestQueue;
  },
): Promise<{ id: string }> {
  await dependencies.authorize(input);
  const broadcast = await dependencies.loadBroadcast({
    actorUserId: input.actorUserId,
    broadcastId: input.broadcastId,
    orgId: input.orgId,
  });

  const from = optionalOverride(input.from) ?? broadcast.from;
  const subject = optionalOverride(input.subject) ?? broadcast.templateSubject;
  const html =
    typeof input.html === "string"
      ? input.html.trim().length > 0
        ? input.html
        : null
      : broadcast.templateHtml;
  // As when the edit is saved: the text is for the HTML it was written with.
  const textStillFits = html === null || sameLines(html, broadcast.templateHtml);
  const text =
    typeof input.text === "string"
      ? input.text.trim().length > 0
        ? input.text
        : null
      : textStillFits
        ? broadcast.templateText
        : null;
  const to = typeof input.to === "string" ? input.to.trim() : "";
  const rendered = renderTemplate(
    {
      html,
      requiredVariables: broadcast.templateRequiredVariables,
      subject,
      text,
    },
    broadcastTestTemplateData(to),
  );

  return dependencies.queue({
    allowAttachments: false,
    enforceActorSendPermission: true,
    payload: {
      from,
      ...(rendered.html === null ? {} : { html: rendered.html }),
      subject: rendered.subject,
      tags: [
        { name: "broadcast_id", value: broadcast.id },
        { name: "broadcast_test", value: "1" },
      ],
      ...(rendered.text === null ? {} : { text: rendered.text }),
      to,
    },
    principal: {
      actorUserId: input.actorUserId,
      apiKeyId: null,
      environment: "live",
      orgId: input.orgId,
      scopes: null,
    },
  });
}
