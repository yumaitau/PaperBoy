import { afterEach, beforeEach, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import type { LocalDatabase } from "../src/db/local";
import { messageAttachments, messages } from "../src/db/schema";
import { AuthorizationError } from "../src/lib/authorization";
import { findOrganizationById } from "../src/lib/organization-reader";
import { paperBoyMcpApiKeyServices } from "../src/mcp/api-key-services";
import { paperBoyMcpAudienceServices } from "../src/mcp/audience-services";
import { paperBoyMcpAutomationServices } from "../src/mcp/automation-services";
import { paperBoyMcpBroadcastServices } from "../src/mcp/broadcast-services";
import { paperBoyMcpDeliveryServices } from "../src/mcp/delivery-services";
import { paperBoyMcpDomainServices } from "../src/mcp/domain-services";
import { paperBoyMcpEmailServices } from "../src/mcp/email-services";
import { paperBoyMcpEventServices } from "../src/mcp/event-services";
import { paperBoyMcpFeedbackServices } from "../src/mcp/feedback-services";
import { paperBoyMcpInvitationServices } from "../src/mcp/invitation-services";
import { paperBoyMcpLogServices } from "../src/mcp/log-services";
import { paperBoyMcpOpenTrackingServices } from "../src/mcp/open-tracking-services";
import { paperBoyMcpOutboundProviderServices } from "../src/mcp/outbound-provider-services";
import { paperBoyMcpReceivedEmailServices } from "../src/mcp/received-email-services";
import { paperBoyMcpRateLimitServices } from "../src/mcp/rate-limit-services";
import { paperBoyMcpSegmentServices } from "../src/mcp/segment-services";
import { createPaperBoyMcpServer } from "../src/mcp/server";
import { paperBoyMcpSuppressionServices } from "../src/mcp/suppression-services";
import { paperBoyMcpTemplateServices } from "../src/mcp/template-services";
import { paperBoyMcpWebhookServices } from "../src/mcp/webhook-services";
import { installD1TestDatabase, rejection, seedOrgUsers } from "./d1-test-helpers";

let local: LocalDatabase;

beforeEach(() => {
  local = installD1TestDatabase();
});

afterEach(() => {
  local.close();
});

test("MCP segment, topic, contact, property, template, and API key tools work end-to-end against real D1 services", async () => {
  const orgId = crypto.randomUUID();
  const adminId = crypto.randomUUID();
  const apiKeyId = crypto.randomUUID();
  const fixedNow = new Date("2026-12-25T05:00:00.000Z");

  await seedOrgUsers(local, {
    members: [{ orgId, role: "owner", userId: adminId }],
    orgs: [orgId],
  });

  const principal = {
    actorUserId: adminId,
    apiKeyId,
    environment: "test" as const,
    orgId,
    scopes: null,
  };

  const server = createPaperBoyMcpServer({
    apiKeys: paperBoyMcpApiKeyServices,
    audiences: paperBoyMcpAudienceServices,
    authorize: async () => principal,
    automations: paperBoyMcpAutomationServices,
    broadcasts: paperBoyMcpBroadcastServices,
    deliveries: paperBoyMcpDeliveryServices,
    domains: paperBoyMcpDomainServices,
    emails: paperBoyMcpEmailServices,
    events: paperBoyMcpEventServices,
    feedback: paperBoyMcpFeedbackServices,
    findOrganization: findOrganizationById,
    invitations: paperBoyMcpInvitationServices,
    logs: paperBoyMcpLogServices,
    now: () => fixedNow,
    openTracking: paperBoyMcpOpenTrackingServices,
    outboundProviders: paperBoyMcpOutboundProviderServices,
    rateLimits: paperBoyMcpRateLimitServices,
    receivedEmails: paperBoyMcpReceivedEmailServices,
    segments: paperBoyMcpSegmentServices,
    suppressions: paperBoyMcpSuppressionServices,
    templates: paperBoyMcpTemplateServices,
    webhooks: paperBoyMcpWebhookServices,
  });

  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "paperboy-d1-test", version: "0.0.1" });
  await Promise.all([
    server.connect(serverTransport),
    client.connect(clientTransport),
  ]);

  try {
    // Create & update a segment (verifies segmentId is stripped before domain validation).
    const createdSegment = await client.callTool({
      arguments: { name: "Weekly" },
      name: "paperboy_create_segment",
    });
    expect(createdSegment.isError).toBeUndefined();
    const segmentId = (
      createdSegment.structuredContent as { segment: { id: string } }
    ).segment.id;

    const updatedSegment = await client.callTool({
      arguments: { name: "Monthly", segmentId },
      name: "paperboy_update_segment",
    });
    expect(updatedSegment.isError).toBeUndefined();
    expect(
      (updatedSegment.structuredContent as { segment: { name: string } }).segment
        .name,
    ).toBe("Monthly");

    // Create & update a topic (verifies topicId is stripped before domain validation).
    const createdTopic = await client.callTool({
      arguments: { defaultSubscription: "opt_in", name: "News" },
      name: "paperboy_create_topic",
    });
    expect(createdTopic.isError).toBeUndefined();
    const topicId = (createdTopic.structuredContent as { topic: { id: string } })
      .topic.id;

    const updatedTopic = await client.callTool({
      arguments: {
        description: "Product updates",
        name: "Release notes",
        topicId,
        visibility: "public",
      },
      name: "paperboy_update_topic",
    });
    expect(updatedTopic.isError).toBeUndefined();
    expect(
      (
        updatedTopic.structuredContent as {
          topic: { description: string | null; name: string; visibility: string };
        }
      ).topic,
    ).toMatchObject({
      description: "Product updates",
      name: "Release notes",
      visibility: "public",
    });

    // Create & update a contact property + org contact + contact topics.
    const createdProp = await client.callTool({
      arguments: { fallbackValue: 1, key: "seats", type: "number" },
      name: "paperboy_create_contact_property",
    });
    expect(createdProp.isError).toBeUndefined();
    const propertyId = (
      createdProp.structuredContent as { contactProperty: { id: string } }
    ).contactProperty.id;

    const badPropUpdate = await client.callTool({
      arguments: { fallbackValue: "not-a-number", propertyId },
      name: "paperboy_update_contact_property",
    });
    expect(badPropUpdate.isError).toBe(true);

    const updatedProp = await client.callTool({
      arguments: { fallbackValue: 10, propertyId },
      name: "paperboy_update_contact_property",
    });
    expect(updatedProp.isError).toBeUndefined();
    expect(
      (
        updatedProp.structuredContent as {
          contactProperty: { fallbackValue: string | null };
        }
      ).contactProperty.fallbackValue,
    ).toBe("10");

    const createdContact = await client.callTool({
      arguments: {
        email: "ada@example.net",
        firstName: "Ada",
        segments: [{ id: segmentId }],
        topics: [{ id: topicId, subscription: "opt_in" }],
      },
      name: "paperboy_create_org_contact",
    });
    expect(createdContact.isError).toBeUndefined();
    const contactId = (
      createdContact.structuredContent as { contact: { id: string } }
    ).contact.id;

    const updatedContact = await client.callTool({
      arguments: { contactId, lastName: "Lovelace" },
      name: "paperboy_update_org_contact",
    });
    expect(updatedContact.isError).toBeUndefined();
    expect(
      (updatedContact.structuredContent as { contact: { lastName: string | null } })
        .contact.lastName,
    ).toBe("Lovelace");

    const updatedTopics = await client.callTool({
      arguments: {
        contactId,
        topics: [{ id: topicId, subscription: "opt_out" }],
      },
      name: "paperboy_update_contact_topics",
    });
    expect(updatedTopics.isError).toBeUndefined();

    // Update a template with ONLY the react field.
    const createdTemplate = await client.callTool({
      arguments: {
        html: "<p>Hello</p>",
        name: "Welcome",
        subject: "Welcome",
      },
      name: "paperboy_create_template",
    });
    expect(createdTemplate.isError).toBeUndefined();
    const templateId = (
      createdTemplate.structuredContent as { template: { id: string } }
    ).template.id;

    const reactOnlyUpdate = await client.callTool({
      arguments: { react: "export default () => <p>Hello</p>;", templateId },
      name: "paperboy_update_template",
    });
    expect(reactOnlyUpdate.isError).toBeUndefined();
    expect(
      (reactOnlyUpdate.structuredContent as { template: { react: string | null } })
        .template.react,
    ).toBe("export default () => <p>Hello</p>;");

    // Create an API key omitting optional expiresAt and scopes.
    const createdKey = await client.callTool({
      arguments: { name: "Scoped test key" },
      name: "paperboy_create_api_key",
    });
    expect(createdKey.isError).toBeUndefined();
    expect(
      (createdKey.structuredContent as { apiKey: { environment: string; name: string } })
        .apiKey,
    ).toMatchObject({
      environment: "test",
      name: "Scoped test key",
    });
  } finally {
    await Promise.all([client.close(), server.close()]);
  }
});

test("MCP attachment listing and detail sign download URLs in constant D1 SELECTs without N+1", async () => {
  const previousShareKey = process.env.PAPERBOY_SHARE_SIGNING_KEY;
  const previousPublicUrl = process.env.PAPERBOY_PUBLIC_URL;
  process.env.PAPERBOY_SHARE_SIGNING_KEY = Buffer.alloc(32, 9).toString("base64url");
  process.env.PAPERBOY_PUBLIC_URL = "https://paperboy.example.com";

  const orgId = crypto.randomUUID();
  const adminId = crypto.randomUUID();
  const messageId = crypto.randomUUID();
  const attachmentIds = [
    crypto.randomUUID(),
    crypto.randomUUID(),
    crypto.randomUUID(),
    crypto.randomUUID(),
  ];

  await seedOrgUsers(local, {
    members: [{ orgId, role: "owner", userId: adminId }],
    orgs: [orgId],
  });

  const now = new Date("2026-12-25T05:00:00.000Z");
  await local.db.insert(messages).values({
    createdAt: now,
    deliveryMode: "test-sink",
    environment: "test",
    from: "sender@example.com",
    id: messageId,
    nextAttemptAt: now,
    orgId,
    outboundProvider: "test-sink",
    status: "queued",
    subject: "Attachment test",
    textBody: "Hello",
    to: ["reader@example.net"],
    updatedAt: now,
  });

  await local.db.insert(messageAttachments).values(
    attachmentIds.map((id, position) => ({
      byteSize: 128 + position,
      contentSha256: "a".repeat(64),
      contentType: "application/pdf",
      createdAt: now,
      filename: `report-${position + 1}.pdf`,
      id,
      messageId,
      position,
      storageKey: `orgs/${orgId}/messages/${messageId}/${id}.pdf`,
    })),
  );

  let selectCount = 0;
  const origQuery = local.sqlite.query.bind(local.sqlite);
  local.sqlite.query = ((source: string) => {
    if (/^\s*select\b/i.test(source)) {
      selectCount += 1;
    }
    return origQuery(source);
  }) as typeof local.sqlite.query;

  const principal = {
    actorUserId: adminId,
    apiKeyId: crypto.randomUUID(),
    environment: "test" as const,
    orgId,
    scopes: null,
  };

  const server = createPaperBoyMcpServer({
    apiKeys: paperBoyMcpApiKeyServices,
    audiences: paperBoyMcpAudienceServices,
    authorize: async () => principal,
    automations: paperBoyMcpAutomationServices,
    broadcasts: paperBoyMcpBroadcastServices,
    deliveries: paperBoyMcpDeliveryServices,
    domains: paperBoyMcpDomainServices,
    emails: paperBoyMcpEmailServices,
    events: paperBoyMcpEventServices,
    feedback: paperBoyMcpFeedbackServices,
    findOrganization: findOrganizationById,
    invitations: paperBoyMcpInvitationServices,
    logs: paperBoyMcpLogServices,
    now: () => now,
    openTracking: paperBoyMcpOpenTrackingServices,
    outboundProviders: paperBoyMcpOutboundProviderServices,
    rateLimits: paperBoyMcpRateLimitServices,
    receivedEmails: paperBoyMcpReceivedEmailServices,
    segments: paperBoyMcpSegmentServices,
    suppressions: paperBoyMcpSuppressionServices,
    templates: paperBoyMcpTemplateServices,
    webhooks: paperBoyMcpWebhookServices,
  });

  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "paperboy-d1-attachments", version: "0.0.1" });
  await Promise.all([
    server.connect(serverTransport),
    client.connect(clientTransport),
  ]);

  try {
    selectCount = 0;
    const listed = await client.callTool({
      arguments: { messageId },
      name: "paperboy_list_email_attachments",
    });
    expect(listed.isError).toBeUndefined();
    const listBody = listed.structuredContent as {
      attachments: { downloadUrl: string; filename: string; id: string }[];
    };
    expect(listBody.attachments).toHaveLength(4);
    for (const item of listBody.attachments) {
      expect(item.downloadUrl).toStartWith(
        "https://paperboy.example.com/api/v1/attachments/download?token=",
      );
    }
    // 3 SELECTs: orgMembers -> messages -> messageAttachments (no 3*N re-checks per attachment).
    expect(selectCount).toBe(3);

    selectCount = 0;
    const detail = await client.callTool({
      arguments: { attachmentId: attachmentIds[0]!, messageId },
      name: "paperboy_get_email_attachment",
    });
    expect(detail.isError).toBeUndefined();
    const detailBody = detail.structuredContent as {
      attachment: { downloadUrl: string; filename: string; id: string };
    };
    expect(detailBody.attachment.id).toBe(attachmentIds[0]);
    expect(detailBody.attachment.downloadUrl).toStartWith(
      "https://paperboy.example.com/api/v1/attachments/download?token=",
    );
    // 2 SELECTs: orgMembers -> inner-joined messageAttachments + messages.
    expect(selectCount).toBe(2);
  } finally {
    await Promise.all([client.close(), server.close()]);
    if (previousShareKey === undefined) {
      delete process.env.PAPERBOY_SHARE_SIGNING_KEY;
    } else {
      process.env.PAPERBOY_SHARE_SIGNING_KEY = previousShareKey;
    }
    if (previousPublicUrl === undefined) {
      delete process.env.PAPERBOY_PUBLIC_URL;
    } else {
      process.env.PAPERBOY_PUBLIC_URL = previousPublicUrl;
    }
  }
});

test("MCP domain services enforce API key scopes before membership lookup", async () => {
  const error = await rejection(
    Promise.resolve().then(() =>
      paperBoyMcpDomainServices.list({
        actorUserId: null,
        apiKeyId: crypto.randomUUID(),
        environment: "test",
        orgId: crypto.randomUUID(),
        scopes: ["messages.read"],
      }),
    ),
  );
  expect(error).toBeInstanceOf(AuthorizationError);
});

test("MCP contact import infers canonical CSV headers when columnMap is omitted and send_event batches contact lookup", async () => {
  const orgId = crypto.randomUUID();
  const adminId = crypto.randomUUID();
  const fixedNow = new Date("2026-12-25T06:00:00.000Z");

  await seedOrgUsers(local, {
    members: [{ orgId, role: "owner", userId: adminId }],
    orgs: [orgId],
  });

  const principal = {
    actorUserId: adminId,
    apiKeyId: crypto.randomUUID(),
    environment: "test" as const,
    orgId,
    scopes: null,
  };

  const server = createPaperBoyMcpServer({
    apiKeys: paperBoyMcpApiKeyServices,
    audiences: paperBoyMcpAudienceServices,
    authorize: async () => principal,
    automations: paperBoyMcpAutomationServices,
    broadcasts: paperBoyMcpBroadcastServices,
    deliveries: paperBoyMcpDeliveryServices,
    domains: paperBoyMcpDomainServices,
    emails: paperBoyMcpEmailServices,
    events: paperBoyMcpEventServices,
    feedback: paperBoyMcpFeedbackServices,
    findOrganization: findOrganizationById,
    invitations: paperBoyMcpInvitationServices,
    logs: paperBoyMcpLogServices,
    now: () => fixedNow,
    openTracking: paperBoyMcpOpenTrackingServices,
    outboundProviders: paperBoyMcpOutboundProviderServices,
    rateLimits: paperBoyMcpRateLimitServices,
    receivedEmails: paperBoyMcpReceivedEmailServices,
    segments: paperBoyMcpSegmentServices,
    suppressions: paperBoyMcpSuppressionServices,
    templates: paperBoyMcpTemplateServices,
    webhooks: paperBoyMcpWebhookServices,
  });

  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "paperboy-d1-import-events", version: "0.0.1" });
  await Promise.all([
    server.connect(serverTransport),
    client.connect(clientTransport),
  ]);

  try {
    const imported = await client.callTool({
      arguments: {
        csv: "email,first_name,last_name\ngrace@example.net,Grace,Hopper\n",
      },
      name: "paperboy_create_contact_import",
    });
    expect(imported.isError).toBeUndefined();
    expect(
      (
        imported.structuredContent as {
          contactImport: { createdRows: number; status: string };
        }
      ).contactImport,
    ).toMatchObject({ createdRows: 1, status: "completed" });

    const contactRes = await client.callTool({
      arguments: { contactId: "grace@example.net" },
      name: "paperboy_get_org_contact",
    });
    expect(contactRes.isError).toBeUndefined();
    const contactId = (
      contactRes.structuredContent as { contact: { id: string } }
    ).contact.id;

    const eventDef = await client.callTool({
      arguments: {
        name: "account.upgraded",
        schema: { plan: "string" },
      },
      name: "paperboy_create_event",
    });
    expect(eventDef.isError).toBeUndefined();

    const sent = await client.callTool({
      arguments: {
        contactId,
        event: "account.upgraded",
        payload: { plan: "scale" },
      },
      name: "paperboy_send_event",
    });
    expect(sent.isError).toBeUndefined();
    expect(
      (
        sent.structuredContent as {
          occurrence: { contactEmail: string; name: string };
        }
      ).occurrence,
    ).toMatchObject({
      contactEmail: "grace@example.net",
      name: "account.upgraded",
    });
  } finally {
    await Promise.all([client.close(), server.close()]);
  }
});
