import { answer, form, signInAs, signUp } from "./support/console";
import { afterEach, beforeEach, expect, test } from "bun:test";
import type { LocalDatabase } from "../src/db/local";
import { createAudience, createContact } from "../src/lib/audiences";
import { createBroadcast } from "../src/lib/broadcasts";
import { getTemplate, listTemplates, listTemplateSummaries } from "../src/lib/templates";
import { installD1TestDatabase } from "./d1-test-helpers";

let local: LocalDatabase;
let orgId: string;
let actorUserId: string;

beforeEach(async () => {
  local = installD1TestDatabase();
  const owner = await signUp("Owner");
  ({ id: actorUserId, orgId } = owner);
  signInAs(owner);
});
afterEach(() => {
  signInAs(null);
  local.close();
});

test("console templates can be created, published, and scheduled for a broadcast", async () => {
  const actions = await import("../src/app/app/templates/actions");
  const draft = form({
    name: "Console newsletter",
    subject: "Hello readers",
    text: "Newsletter content",
  });
  expect(await answer(() => actions.createTemplateAction(draft))).toBe("/app/templates?saved=created");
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
  // The console's lists name templates without reading their bodies.
  const [summary] = await listTemplateSummaries({ actorUserId, orgId });
  expect(summary).toMatchObject({ id: template!.id, name: template!.name, status: "draft" });
  expect(summary).not.toHaveProperty("html");
  expect(summary).not.toHaveProperty("text");
  await expect(
    listTemplateSummaries({ actorUserId: "someone-else", orgId }),
  ).rejects.toMatchObject({ code: "MEMBERSHIP_REQUIRED" });

  const publish = form({ templateId: template!.id });
  expect(await answer(() => actions.publishTemplateAction(publish))).toBe(
    "/app/templates?saved=published",
  );
  const published = await getTemplate({ actorUserId, orgId, templateId: template!.id });
  expect(published.status).toBe("published");
  expect(published.publishedVersion).toBe(1);
  const broadcast = await createBroadcast(input, dependencies);
  expect(broadcast.status).toBe("scheduled");
  expect(broadcast.progress.total).toBe(1);
});

