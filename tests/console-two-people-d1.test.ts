/** What the console does when somebody else has changed the same thing, or a list was searched. */
import { answer, form, signInAs, signUp } from "./support/console";
import { afterEach, beforeEach, expect, test } from "bun:test";
import type { LocalDatabase } from "../src/db/local";
import { createAudience, createContact } from "../src/lib/audiences";
import { createBroadcast, getBroadcast } from "../src/lib/broadcasts";
import { createSuppression } from "../src/lib/suppressions";
import { createTemplate, getTemplate, listTemplateSummaries, publishTemplate, updateTemplate } from "../src/lib/templates";
import { installD1TestDatabase } from "./d1-test-helpers";

let local: LocalDatabase;
let actor: { actorUserId: string; orgId: string };
beforeEach(async () => {
  local = installD1TestDatabase();
  const owner = await signUp("Owner");
  actor = { actorUserId: owner.id, orgId: owner.orgId };
  signInAs(owner);
});
afterEach(() => {
  signInAs(null);
  local.close();
});

test("a mistake in the form does not hide that somebody else has saved the broadcast", async () => {
  const { updateBroadcastAction } = await import("../src/app/app/broadcasts/actions");
  const audience = await createAudience({ ...actor, payload: { name: "Readers" } });
  await createContact({ ...actor, audienceId: audience.id, payload: { email: "r@example.net" } });
  const template = await createTemplate({ ...actor, payload: { html: "<p>Old</p>", name: "News", subject: "News" } });
  await publishTemplate({ ...actor, templateId: template.id });
  const { id } = await createBroadcast(
    {
      payload: {
        audience_id: audience.id,
        from: "news@example.net",
        name: "News",
        scheduled_for: "2030-01-01T00:00:00.000Z",
        template_id: template.id,
      },
      principal: { ...actor, apiKeyId: null, environment: "test", scopes: null },
    },
    { unsubscribeUrl: (contact: string) => `https://paperboy.test/unsubscribe?contact=${contact}` },
  );
  const version = async () => (await getBroadcast({ ...actor, broadcastId: id })).updatedAt.getTime();
  const save = async (values: { from?: string; scheduleText?: string; version: number }) => {
    const url = await answer(() =>
      updateBroadcastAction(
        form({
          audienceId: "",
          broadcastId: id,
          from: values.from ?? "news@example.net",
          html: "<p>New</p>",
          scheduleReference: new Date().toISOString(),
          scheduleText: values.scheduleText ?? "1 January 2030 at 10:00 am",
          subject: "News",
          version: String(values.version),
        }),
      ),
    );
    return String(url).split("?")[1];
  };
  const opened = await version();
  expect(await save({ version: opened })).toBe("success=updated");
  expect(await save({ from: "news@", version: opened })).toBe("error=changed-elsewhere");
  expect(await save({ scheduleText: "someday", version: opened })).toBe("error=changed-elsewhere");
  // The same mistakes on what is there now are about the mistakes.
  expect(await save({ from: "news@", version: await version() })).toBe("error=validation");
  expect(await save({ scheduleText: "someday", version: await version() })).toBe("error=invalid-schedule");
});

test("only the version of a template that was looked at is published", async () => {
  const { publishTemplateAction } = await import("../src/app/app/templates/actions");
  const { id, version } = await createTemplate({ ...actor, payload: { name: "News", subject: "News", text: "Seen" } });
  await updateTemplate({ ...actor, payload: { text: "Half-finished" }, templateId: id });
  // Both of the page's Publish buttons know the version: the list's and the editor's.
  expect((await listTemplateSummaries(actor))[0]!.version).toBe(version + 1);
  const publish = (seen: number) =>
    answer(() => publishTemplateAction(form({ templateId: id, version: String(seen) })));
  const refused = new URL(String(await publish(version)), "https://paperboy.test");
  expect(refused.searchParams.get("error")).toContain("so it was not published");
  expect(refused.searchParams.get("template")).toBe(id);
  expect((await getTemplate({ ...actor, templateId: id })).status).toBe("draft");
  expect(await publish(version + 1)).toBe("/app/templates?saved=published");
});

test("changing a suppression keeps the search it was found by", async () => {
  const actions = await import("../src/app/app/suppressions/actions");
  const { id } = await createSuppression({ ...actor, payload: { email: "ann@example.net", reason: "manual" } });
  const row = (values: Record<string, string>) =>
    form({ email: "ann@example.net", filterQuery: "ann+@", filterReason: "manual", suppressionId: id, ...values });
  const place = "/app/suppressions?query=ann%2B%40&reason=manual";
  expect(await answer(() => actions.updateSuppressionAction(row({ reason: "bounced" })))).toBe(`${place}&saved=updated`);
  expect(await answer(() => actions.updateSuppressionAction(row({ reason: "nonsense" })))).toStartWith(`${place}&error=`);
  expect(await answer(() => actions.deleteSuppressionAction(row({})))).toStartWith(`${place}&error=Confirm`);
  expect(await answer(() => actions.deleteSuppressionAction(row({ confirm: "yes" })))).toBe(`${place}&saved=deleted`);
});
