/** What the console says and shows must be what happens. */
import { answer, form, signInAs, signUp, type ConsoleUser } from "./support/console";
import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { eq } from "drizzle-orm";
import type { LocalDatabase } from "../src/db/local";
import { broadcasts, contacts, events, messages, orgs, users } from "../src/db/schema";
import { createAudience, getActiveAudienceContacts, importContacts, listSendableAudiences } from "../src/lib/audiences";
import { updateScheduledBroadcast } from "../src/lib/broadcasts";
import { getEmailMetrics } from "../src/lib/email-metrics";
import { setJobQueueProducer } from "../src/lib/job-queue";
import { createContactImport } from "../src/lib/segments";
import { importSuppressions } from "../src/lib/suppressions";
import { createTemplate, getTemplate, publishTemplate } from "../src/lib/templates";
import { installD1TestDatabase } from "./d1-test-helpers";

const { getPaperBoyDashboardExport } = await import("../src/lib/dashboard");
const { createBroadcastAction, sendBroadcastTestEmailAction, updateBroadcastAction } = await import("../src/app/app/broadcasts/actions");
const { importContactsAction } = await import("../src/app/app/audiences/actions");
const { importSuppressionsAction } = await import("../src/app/app/suppressions/actions");
const { createTemplateAction, updateTemplateAction } = await import("../src/app/app/templates/actions");

const environment = {
  PAPERBOY_CLOUDFLARE_EMAIL_SENDER_DOMAINS: "shop.example.com",
  PAPERBOY_OPEN_TRACKING_SIGNING_KEY: randomBytes(32).toString("base64"),
  PAPERBOY_PUBLIC_URL: "https://paperboy.test",
  PAPERBOY_UNSUBSCRIBE_SIGNING_KEY: randomBytes(32).toString("base64"),
};
const original = Object.keys(environment).map((name) => [name, process.env[name]] as const);
const worker = globalThis as { __PAPERBOY_ENV__?: unknown };
let local: LocalDatabase;
let owner: ConsoleUser;
let actor: { actorUserId: string; orgId: string };
beforeEach(async () => {
  Object.assign(process.env, environment);
  worker.__PAPERBOY_ENV__ = { EMAIL: { send: async () => ({ messageId: "accepted" }) } };
  setJobQueueProducer({ send: async () => undefined });
  local = installD1TestDatabase();
  owner = await signUp("Owner");
  await local.db.update(orgs).set({ outboundProvider: "cloudflare-email" });
  await local.db.update(users).set({ emailVerified: true });
  actor = { actorUserId: owner.id, orgId: owner.orgId };
  signInAs(owner);
});
afterEach(() => {
  signInAs(null);
  setJobQueueProducer(null);
  delete worker.__PAPERBOY_ENV__;
  local.close();
});
afterAll(() => {
  for (const [name, value] of original) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

async function audience(csv: string, name = "Readers") {
  const { id } = await createAudience({ ...actor, payload: { name } });
  await importContacts({ ...actor, audienceId: id, csv });
  return id;
}
async function template(payload: Record<string, unknown>) {
  const { id } = await createTemplate({ ...actor, payload: { name: "Edition", subject: "Sale", ...payload } });
  await publishTemplate({ ...actor, templateId: id });
  return id;
}
const stored = async () => (await local.db.select().from(broadcasts))[0];

const create = async (fields: Record<string, string>) =>
  answer(async () =>
    createBroadcastAction(
      form({
        audienceId: await audience("email\nann@example.net"),
        consentConfirmed: "yes",
        delivery: "now",
        from: "news@shop.example.com",
        name: "Sale",
        templateId: await template({ html: "<p>It ends Friday.</p>", text: "It ends Friday." }),
        ...fields,
      }),
    ),
  );

test("a broadcast with a time is not sent at once, whatever else was chosen", async () => {
  expect(await create({ scheduledLocal: "2090-03-01T09:00" })).toBe("/app/broadcasts?error=now-or-later");
  expect(await stored()).toBeUndefined();
});

test("an edited broadcast says the same in its text part as in its HTML", async () => {
  await create({ delivery: "scheduled", scheduledLocal: "2090-03-01T09:00" });
  const { id, templateHtml } = await stored();
  const edit = (html: string, subject = "Sale") =>
    answer(() =>
      updateBroadcastAction(
        form({ broadcastId: id, from: "news@shop.example.com", html, scheduleText: "1 March 2090 at 9 am", subject }),
      ),
    );
  // Browsers send the ends of lines in their own way, which changes nothing.
  expect(await edit(templateHtml!.replaceAll("\n", "\r\n"), "Big sale")).toContain("success=updated");
  expect((await stored()).templateText).toContain("Friday");
  // Without a text part, one is made from the HTML when it is delivered.
  expect(await edit("<p>It ends Monday.</p>")).toContain("success=updated");
  expect(await stored()).toMatchObject({ templateHtml: expect.stringContaining("Monday"), templateText: null });

  for (const [html, subject] of [["<p>Dear {{first_name}}</p>", "Sale"], ["<p>Hello</p>", "{{first_name}}!"]]) {
    expect(await edit(html, subject)).toContain("error=template-variables");
  }
  expect((await stored()).templateHtml).toContain("Monday");
});

test("a planned broadcast can move to another template, whole or with other HTML", async () => {
  await create({ delivery: "scheduled", scheduledLocal: "2090-03-01T09:00" });
  const { id: broadcastId } = await stored();
  const other = await template({
    html: "<p>New {{contact.name}}</p>",
    name: "Other",
    required_variables: ["contact.name"],
    subject: "Other",
    text: "New text",
  });
  const update = (payload: Record<string, unknown>) =>
    updateScheduledBroadcast({ ...actor, broadcastId, payload });
  await update({ template_id: other });
  expect(await stored()).toMatchObject({
    sourceTemplateId: other,
    templateHtml: expect.stringContaining("New {{contact.name}}"),
    templateName: "Other",
    templateSubject: "Other",
    templateText: expect.stringContaining("New text"),
  });
  // The text of the template was not written for this HTML.
  await update({ html: "<p>Mine</p>", subject: "Mine", template_id: other });
  expect(await stored()).toMatchObject({
    templateHtml: expect.stringContaining("Mine"),
    templateName: "Other",
    templateSubject: "Mine",
    templateText: null,
  });
  // It was written for its own HTML, also when that is sent along.
  await update({ html: "<p>New {{contact.name}}</p>", template_id: other });
  expect((await stored()).templateText).toContain("New text");
  const draft = await createTemplate({ ...actor, payload: { name: "Draft", subject: "Draft", text: "Draft" } });
  const before = await stored();
  await expect(update({ template_id: draft.id })).rejects.toMatchObject({ code: "TEMPLATE_NOT_PUBLISHED" });
  expect(await stored()).toEqual(before);
});

test("a test of an edited broadcast says what the broadcast will", async () => {
  await create({ delivery: "scheduled", scheduledLocal: "2090-03-01T09:00" });
  const { id, templateHtml } = await stored();
  const tested = async (html: string) => {
    await local.db.delete(messages);
    const state = await sendBroadcastTestEmailAction(
      { error: null, queuedId: null },
      form({ broadcastId: id, from: "news@shop.example.com", html, subject: "Sale", to: owner.email }),
    );
    expect(state.error).toBeNull();
    return (await local.db.select().from(messages))[0];
  };
  expect((await tested(templateHtml!)).textBody).toContain("Friday");
  expect(await tested("<p>It ends Monday.</p>")).toMatchObject({
    html: expect.stringContaining("Monday"),
    textBody: null,
  });
});

test("a broadcast changed in the meantime is not undone by an older tab", async () => {
  await create({ delivery: "scheduled", scheduledLocal: "2090-03-01T09:00" });
  const opened = await stored();
  const save = (fields: Record<string, string>, version: Date) =>
    answer(() =>
      updateBroadcastAction(
        form({
          broadcastId: opened.id,
          from: "news@shop.example.com",
          html: opened.templateHtml!,
          scheduleText: "1 March 2090 at 9 am",
          subject: "Sale",
          version: String(version.getTime()),
          ...fields,
        }),
      ),
    );
  expect(await save({ scheduleText: "2 March 2090 at 9 am" }, opened.updatedAt)).toContain("success=updated");
  const moved = await stored();
  expect(await save({ subject: "Big sale" }, opened.updatedAt)).toContain("error=changed-elsewhere");
  expect(await stored()).toEqual(moved);
  expect(await save({ subject: "Big sale" }, moved.updatedAt)).toContain("success=updated");
});

test("a template saved in the meantime is not undone by an older tab", async () => {
  const templateId = await template({ html: "<p>Old</p>" });
  const opened = String((await getTemplate({ ...actor, templateId })).version);
  const save = (fields: Record<string, string>, version: string) =>
    answer(() =>
      updateTemplateAction(
        form({ html: "<p>Old</p>", name: "Edition", requiredVariables: "", subject: "Sale", templateId, text: "", version, ...fields }),
      ),
    );
  expect(await save({ subject: "New subject" }, opened)).toContain("saved=updated");
  expect(decodeURIComponent(await save({ html: "<p>New</p>" }, opened))).toContain("Somebody has saved this template");
  const now = await getTemplate({ ...actor, templateId });
  expect(now).toMatchObject({ html: "<p>Old</p>", subject: "New subject" });
  expect(await save({ html: "<p>New</p>", subject: "New subject" }, String(now.version))).toContain("saved=updated");
});

test("HTML with minified styles can be saved, and mistakes outside them are still found", async () => {
  const save = (html: string) =>
    answer(() =>
      createTemplateAction(form({ html, name: crypto.randomUUID(), requiredVariables: "", subject: "Sale", text: "" })),
    );
  const styles = "@supports (gap:1px){@media (max-width:480px){.col{width:100%!important}}}";
  expect(await save(`<style>${styles}</style><p>Hi {{name}}</p>`)).toContain("saved=created");
  expect(await save(`<STYLE type="text/css">.a{color:{{color}}}</STYLE><p>Hi</p>`)).toContain("saved=created");
  for (const html of ["<p>Hi {{name}</p>", "<p>Hi name}}</p>", "<style>a{}</style><p>{{#if x}}</p>"]) {
    expect(await save(html), html).toContain("error=");
  }
});

test("a refused file says which row is wrong", async () => {
  const rows = Array.from({ length: 50 }, (_, index) => (index === 31 ? "broken" : `reader${index}@example.net`));
  const file = (header: string) => new File([`${header}\n${rows.join("\n")}\n`], "list.csv", { type: "text/csv" });
  const audienceId = await audience("email\nann@example.net");
  for (const refused of [
    await answer(() => importContactsAction(form({ audienceId, csv: file("email") }))),
    await answer(() => importSuppressionsAction(form({ csv: file("email") }))),
  ]) {
    expect(new URL(refused, "https://paperboy.test").searchParams.get("error")).toStartWith("Row 33: ");
  }
  // Excel's plain "CSV" is not UTF-8: é is one byte there.
  const csv = new File([Buffer.from("email,name\nzoe@example.net,Zo\xe9\n", "latin1")], "list.csv");
  for (const refused of [
    await answer(() => importContactsAction(form({ audienceId, csv }))),
    await answer(() => importSuppressionsAction(form({ csv }))),
  ]) {
    expect(new URL(refused, "https://paperboy.test").searchParams.get("error")).toContain("choose Save As and then CSV UTF-8");
  }
});

test("a list leaves the names alone that it says nothing about", async () => {
  const audienceId = await audience("email,name\nann@example.net,Ann\nbob@example.net,Bob\ncat@example.net,Cat\n");
  const load = async (csv: string) => {
    await importContacts({ ...actor, audienceId, csv });
    const rows = await local.db.select({ email: contacts.email, name: contacts.name }).from(contacts).orderBy(contacts.email);
    return rows.map(({ name }) => name);
  };
  // Excel ends a row before its last cells when they are empty.
  expect(await load("email,name\nann@example.net\nbob@example.net,\ncat@example.net,Cate\n")).toEqual(["Ann", null, "Cate"]);
  expect(await load("email\nann@example.net\ncat@example.net\n")).toEqual(["Ann", null, "Cate"]);
  expect(await load("email,name\ndan@example.net\n")).toEqual(["Ann", null, "Cate", null]);
});

test("the number next to an audience is how many people a broadcast reaches", async () => {
  const everybody = "email\nann@example.net\nbob@example.net\ncat@example.net\ndan@example.net\neve@example.net";
  const [first, second] = [await audience(everybody, "First"), await audience("email\nbob@example.net", "Second")];
  await importSuppressions({ ...actor, csv: "email,reason\nbob@example.net,bounced\nnobody@example.net,manual\n" });
  // Out of all mail, on the suppression list as well, and out of this audience only.
  await createContactImport({ ...actor, payload: { csv: "email,unsubscribed\ncat@example.net,true\nbob@example.net,true\n" } });
  local.sqlite.exec(`update contacts set unsubscribed_at = 1 where email = 'dan@example.net' and audience_id = '${first}'`);
  const shown = await listSendableAudiences(actor);
  expect(shown.map(({ name, recipientCount }) => [name, recipientCount]).toSorted()).toEqual([["First", 2], ["Second", 0]]);
  for (const { id, recipientCount } of shown) {
    expect(await getActiveAudienceContacts({ audienceId: id, orgId: actor.orgId })).toHaveLength(recipientCount);
  }
  expect(shown.map(({ id }) => id).toSorted()).toEqual([first, second].toSorted());
});

test("an import keeps every opt-out and every name that the file does not change", async () => {
  await createContactImport({ ...actor, payload: { csv: "email,first_name,last_name\nann@example.net,Ann,Lee\n" } });
  const contact = async () => (await local.db.select().from(contacts).where(eq(contacts.email, "ann@example.net")))[0];
  const load = (payload: Record<string, unknown>) =>
    createContactImport({ ...actor, payload: { on_conflict: "upsert", ...payload } });

  // A row that stops early, and a blank cell, which does clear the name.
  await load({ csv: "email,first_name,last_name\nann@example.net\n" });
  expect(await contact()).toMatchObject({ firstName: "Ann", lastName: "Lee" });
  await load({ csv: "email,first_name,last_name\nann@example.net,,Lee\n" });
  expect(await contact()).toMatchObject({ firstName: null, lastName: "Lee" });
  // An unquoted comma, which moves the opt-out to a column nobody reads.
  const moved = load({ csv: "email,first_name,last_name,unsubscribed\nann@example.net,Acme, Inc,,true\n" });
  await expect(moved).rejects.toMatchObject({ code: "VALIDATION_ERROR", issues: [{ field: "csv.rows.2" }] });
  expect((await contact()).unsubscribedAt).toBeNull();
  // A map that forgets the column.
  await load({ column_map: { email: "E-mail" }, csv: "E-mail,Unsubscribed\nann@example.net,true\n" });
  expect((await contact()).unsubscribedAt).not.toBeNull();
});

test("numbers count recipients, and an export says what the screen does", async () => {
  const broadcast = { name: "broadcast_id", value: crypto.randomUUID() };
  const email = {
    deliveryMode: "live" as const,
    environment: "live" as const,
    from: "news@shop.example.com",
    orgId: actor.orgId,
    outboundProvider: "cloudflare-email" as const,
    sentAt: new Date(),
    status: "sent" as const,
    subject: "News",
    textBody: "News",
  };
  const [bounced] = await local.db
    .insert(messages)
    .values([
      { ...email, tags: [broadcast], to: ["ann@example.net"] },
      { ...email, tags: [broadcast], to: ["bob@example.net"] },
      { ...email, subject: "[Test] News", tags: [broadcast, { name: "broadcast_test", value: "1" }], to: ["me@example.net"] },
    ])
    .returning();
  await local.db.insert(events).values({ data: {}, messageId: bounced.id, sequence: 1, type: "bounced" });

  const { totals } = await getEmailMetrics({
    ...actor,
    environment: "live",
    rawQuery: { broadcast_id: broadcast.value },
  });
  expect(totals.sent).toBe(2);
  const { dashboard, messages: exported } = await getPaperBoyDashboardExport({ ...actor, range: 7, timeZone: "UTC" });
  const status = (list: readonly { id: string; status: string }[]) => list.find(({ id }) => id === bounced.id)?.status;
  expect(status(dashboard.recentEmails)).toBe("bounced");
  expect(status(exported)).toBe("bounced");
});
