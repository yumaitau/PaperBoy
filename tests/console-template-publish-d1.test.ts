import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import type { LocalDatabase } from "../src/db/local";
import { createAudience, createContact } from "../src/lib/audiences";
import { createBroadcast } from "../src/lib/broadcasts";
import { getTemplate, listTemplates, listTemplateSummaries } from "../src/lib/templates";
import { installD1TestDatabase, seedOrgUsers } from "./d1-test-helpers";

let local: LocalDatabase;
let orgId: string;
let actorUserId: string;

class Redirect extends Error {}

beforeEach(async () => {
  local = installD1TestDatabase();
  orgId = crypto.randomUUID();
  actorUserId = crypto.randomUUID();
  await seedOrgUsers(local, {
    members: [{ orgId, role: "admin", userId: actorUserId }],
    orgs: [orgId],
  });
  mock.module("next/cache", () => ({ revalidatePath() {} }));
  mock.module("next/navigation", () => ({
    redirect(path: string) {
      throw new Redirect(path);
    },
  }));
  mock.module("@/lib/session", () => ({
    requireOrganization: async () => ({
      organization: { id: orgId, role: "admin" },
      session: { user: { id: actorUserId } },
    }),
  }));
});
afterEach(() => local.close());

test("console templates can be created, published, and scheduled for a broadcast", async () => {
  const actions = await import("../src/app/app/templates/actions");
  const form = new FormData();
  form.set("name", "Console newsletter");
  form.set("subject", "Hello readers");
  form.set("text", "Newsletter content");
  await expect(actions.createTemplateAction(form)).rejects.toThrow(
    "/app/templates?saved=created",
  );
  const [template] = await listTemplates({ actorUserId, orgId });
  expect(template!.status).toBe("draft");
  const audience = await createAudience({ actorUserId, orgId, payload: { name: "Readers" } });
  await createContact({
    actorUserId,
    audienceId: audience.id,
    orgId,
    payload: { email: "reader@example.net" },
  });
  const input = {
    payload: {
      audience_id: audience.id,
      from: "sender@example.net",
      name: "Newsletter",
      scheduled_for: "2030-01-01T00:00:00.000Z",
      template_id: template!.id,
    },
    principal: { actorUserId, apiKeyId: null, environment: "test" as const, orgId, scopes: null },
  };
  const dependencies = {
    unsubscribeUrl: (id: string) => `https://paperboy.test/unsubscribe?contact=${id}`,
  };
  await expect(createBroadcast(input, dependencies)).rejects.toMatchObject({
    code: "TEMPLATE_NOT_PUBLISHED",
  });
  const publishForm = new FormData();
  publishForm.set("templateId", template!.id);
  // The console's lists name templates without reading their bodies.
  const [summary] = await listTemplateSummaries({ actorUserId, orgId });
  expect(summary).toMatchObject({ id: template!.id, name: template!.name, status: "draft" });
  expect(summary).not.toHaveProperty("html");
  expect(summary).not.toHaveProperty("text");
  await expect(
    listTemplateSummaries({ actorUserId: "someone-else", orgId }),
  ).rejects.toMatchObject({ code: "MEMBERSHIP_REQUIRED" });

  await expect(actions.publishTemplateAction(publishForm)).rejects.toThrow(
    "/app/templates?saved=published",
  );
  const published = await getTemplate({ actorUserId, orgId, templateId: template!.id });
  expect(published.status).toBe("published");
  expect(published.publishedVersion).toBe(1);
  const broadcast = await createBroadcast(input, dependencies);
  expect(broadcast.status).toBe("scheduled");
  expect(broadcast.progress.total).toBe(1);
});

