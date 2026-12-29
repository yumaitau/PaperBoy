/** What the console does when somebody else has changed the same thing, or a list was searched. */
import { answer, form, signInAs, signUp } from "./support/console";
import { afterEach, beforeEach, expect, test } from "bun:test";
import type { LocalDatabase } from "../src/db/local";
import { createAudience, createContact } from "../src/lib/audiences";
import { createBroadcast, getBroadcast } from "../src/lib/broadcasts";
import { createSuppression } from "../src/lib/suppressions";
import { getDomainClickTracking } from "../src/lib/click-tracking";
import { createTemplate, getTemplate, listTemplateSummaries, publishTemplate, updateTemplate } from "../src/lib/templates";
import { installD1TestDatabase } from "./d1-test-helpers";
import { domains } from "../src/db/schema";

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

test("saving a row or the limits leaves alone what somebody else has changed since", async () => {
  const contactActions = await import("../src/app/app/audiences/actions");
  const suppressionActions = await import("../src/app/app/suppressions/actions");
  const organizationActions = await import("../src/app/app/organization/actions");
  const one = (query: string) => local.sqlite.query(query).get();

  // Both open the page. One puts the address right, then the other the name.
  const audience = await createAudience({ ...actor, payload: { name: "Readers" } });
  const contact = await createContact({
    ...actor,
    audienceId: audience.id,
    payload: { email: "ann@exmaple.net", name: "An" },
  });
  const saveContact = (values: Record<string, string>) =>
    answer(() =>
      contactActions.updateContactAction(
        form({
          audienceId: audience.id,
          contactId: contact.id,
          email: "ann@exmaple.net",
          emailWas: "ann@exmaple.net",
          name: "An",
          nameWas: "An",
          ...values,
        }),
      ),
    );
  expect(await saveContact({ email: "ann@example.net" })).toContain("saved=contact-updated");
  expect(await saveContact({ name: "Ann" })).toContain("saved=contact-updated");
  expect(one("select email, name from contacts")).toEqual({ email: "ann@example.net", name: "Ann" });
  // Nothing was changed, so nothing is put back either.
  expect(await saveContact({})).toContain("saved=contact-unchanged");
  expect(one("select email, name from contacts")).toEqual({ email: "ann@example.net", name: "Ann" });
  expect(await saveContact({ name: "" })).toContain("saved=contact-updated");
  expect(one("select email, name from contacts")).toEqual({ email: "ann@example.net", name: null });

  // Putting the old address back would let mail go to the right one again.
  const { id } = await createSuppression({ ...actor, payload: { email: "bob@exmaple.net", reason: "manual" } });
  const saveSuppression = (values: Record<string, string>) =>
    answer(() =>
      suppressionActions.updateSuppressionAction(
        form({
          email: "bob@exmaple.net",
          emailWas: "bob@exmaple.net",
          reason: "manual",
          reasonWas: "manual",
          suppressionId: id,
          ...values,
        }),
      ),
    );
  expect(await saveSuppression({ email: "bob@example.net" })).toContain("saved=updated");
  expect(await saveSuppression({ reason: "complained" })).toContain("saved=updated");
  const suppression = { email: "bob@example.net", reason: "complained" };
  expect(one("select email, reason from email_suppressions")).toEqual(suppression);
  expect(await saveSuppression({})).toContain("saved=unchanged");
  expect(one("select email, reason from email_suppressions")).toEqual(suppression);

  const saveLimits = (values: Record<string, string>) =>
    answer(() =>
      organizationActions.updateRateLimitsAction(
        form({
          liveLimitPerMinute: "",
          liveLimitPerMinuteWas: "",
          pageOrganizationId: actor.orgId,
          testLimitPerMinute: "",
          testLimitPerMinuteWas: "",
          ...values,
        }),
      ),
    );
  expect(await saveLimits({ liveLimitPerMinute: "7" })).toContain("saved=rate-limits");
  expect(await saveLimits({ testLimitPerMinute: "9000" })).toContain("saved=rate-limits");
  const limits = `select live_rate_limit_per_minute as live, test_rate_limit_per_minute as test
    from orgs where id = '${actor.orgId}'`;
  expect(one(limits)).toEqual({ live: 7, test: 9000 });
  expect(await saveLimits({})).toContain("saved=rate-limits-unchanged");
  expect(one(limits)).toEqual({ live: 7, test: 9000 });
});

test("an old page brings back neither a retired tracking address nor tracking itself", async () => {
  const { updateDomainClickTrackingAction } = await import("../src/app/app/domains/actions");
  const domainId = crypto.randomUUID();
  await local.db.insert(domains).values({
    clickTrackingEnabled: false,
    clickTrackingSubdomain: "old.example.net",
    id: domainId,
    name: "example.net",
    orgId: actor.orgId,
    verificationToken: "token",
  });
  const now = async () => {
    const { enabled, trackingSubdomain } = await getDomainClickTracking({ ...actor, domainId });
    return { enabled, trackingSubdomain };
  };
  // What the page showed: a box without a tick sends nothing.
  const save = (values: Record<string, string>) =>
    answer(() =>
      updateDomainClickTrackingAction(
        form({
          domainId,
          enabledWas: "",
          trackingSubdomain: "old.example.net",
          trackingSubdomainWas: "old.example.net",
          ...values,
        }),
      ),
    );
  const environment = { ...process.env };
  process.env.PAPERBOY_OPEN_TRACKING_SIGNING_KEY = Buffer.alloc(32, 5).toString("base64");
  process.env.PAPERBOY_PUBLIC_URL = "https://paperboy.test";
  try {
    expect(await save({ trackingSubdomain: "new.example.net" })).toContain("saved=click-tracking");
    expect(await save({ enabled: "on" })).toContain("saved=click-tracking");
    expect(await now()).toEqual({ enabled: true, trackingSubdomain: "new.example.net" });
    expect(await save({})).toContain("saved=click-tracking-unchanged");
    expect(await now()).toEqual({ enabled: true, trackingSubdomain: "new.example.net" });

    // Now a page from when it was on: one turns it off, the other changes the address.
    expect(await save({ enabledWas: "on" })).toContain("saved=click-tracking");
    expect(await save({ enabled: "on", enabledWas: "on", trackingSubdomain: "" })).toContain("saved=click-tracking");
    expect(await now()).toEqual({ enabled: false, trackingSubdomain: null });
  } finally {
    process.env = environment;
  }
});
