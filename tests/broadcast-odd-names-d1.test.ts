import "./support/d1-test-env";
import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { eq } from "drizzle-orm";
import type { LocalDatabase } from "../src/db/local";
import { broadcastRecipients, broadcasts, contacts, messages, orgs } from "../src/db/schema";
import { createAudience, createContact } from "../src/lib/audiences";
import { createBroadcast, processBroadcastJob, updateScheduledBroadcast } from "../src/lib/broadcasts";
import { setJobQueueProducer } from "../src/lib/job-queue";
import { createTemplate, publishTemplate } from "../src/lib/templates";
import { installD1TestDatabase, seedOrgUsers } from "./d1-test-helpers";

/** Names that contacts can have, with whether they make a usable subject by themselves. */
const NAMES: [name: string | null, usable: boolean][] = [
  ["Ada", true],
  ["\ud800", true],
  ["a\udfffb", true],
  ["İ", true],
  ["{{name}}", true],
  ["{{unsubscribe_url}}", true],
  ["<script>", true],
  ["&#0;", true],
  ["\u202e", true],
  ["x".repeat(200), true],
  ["'; drop table contacts; --", true],
  ['"', true],
  ["\\", true],
  ["\u2028", false],
  ["\ufeff", false],
  ["", false],
  [null, false],
];

const settings = {
  PAPERBOY_CLOUDFLARE_EMAIL_SENDER_DOMAINS: "sender.example.com",
  PAPERBOY_PUBLIC_URL: "https://paperboy.example",
  PAPERBOY_UNSUBSCRIBE_SIGNING_KEY: randomBytes(32).toString("base64"),
};
const previous = Object.fromEntries(Object.keys(settings).map((name) => [name, process.env[name]]));
const actor = { actorUserId: crypto.randomUUID(), orgId: crypto.randomUUID() };
let local: LocalDatabase;

beforeAll(async () => {
  Object.assign(process.env, settings);
  (globalThis as { __PAPERBOY_ENV__?: unknown }).__PAPERBOY_ENV__ = {
    EMAIL: { send: async () => ({ messageId: "<sent@example.com>" }) },
  };
  setJobQueueProducer({ send: async () => undefined });
  local = installD1TestDatabase();
  await seedOrgUsers(local, {
    members: [{ orgId: actor.orgId, role: "admin", userId: actor.actorUserId }],
    orgs: [actor.orgId],
  });
  await local.db.update(orgs).set({
    liveRateLimitPerMinute: 10_000,
    outboundProvider: "cloudflare-email",
    testRateLimitPerMinute: 20_000,
  });
});
afterAll(() => {
  setJobQueueProducer(null);
  delete (globalThis as { __PAPERBOY_ENV__?: unknown }).__PAPERBOY_ENV__;
  for (const [name, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  local.close();
});

async function broadcast(subject: string) {
  const { db } = local;
  const audience = await createAudience({ ...actor, payload: { name: subject } });
  for (const [index, [name]] of NAMES.entries()) {
    await createContact({
      ...actor,
      audienceId: audience.id,
      payload: { email: `reader${index}@example.net`, name },
    });
  }
  const template = await createTemplate({
    ...actor,
    payload: { html: "<p>Dear {{name}}</p>", name: subject, subject, text: "Dear {{name}}" },
  });
  await publishTemplate({ ...actor, templateId: template.id });
  const { id } = await createBroadcast({
    payload: {
      audience_id: audience.id,
      from: "news@sender.example.com",
      name: subject,
      template_id: template.id,
    },
    principal: { ...actor, apiKeyId: null, environment: "live", scopes: null },
  });
  await processBroadcastJob({ broadcastId: id, orgId: actor.orgId });
  const [{ status }] = (await db.select().from(broadcasts).where(eq(broadcasts.id, id))) as [
    typeof broadcasts.$inferSelect,
  ];
  const recipients = await db
    .select({
      failureCode: broadcastRecipients.failureCode,
      name: contacts.name,
      status: broadcastRecipients.status,
      subject: messages.subject,
    })
    .from(broadcastRecipients)
    .innerJoin(contacts, eq(contacts.id, broadcastRecipients.contactId))
    .leftJoin(messages, eq(messages.id, broadcastRecipients.messageId))
    .where(eq(broadcastRecipients.broadcastId, id));
  expect(recipients).toHaveLength(NAMES.length);
  return { recipients, status };
}

test("whatever a contact is called, a broadcast reaches everyone", async () => {
  const { recipients, status } = await broadcast("News for {{name}}");
  expect(recipients.filter((recipient) => recipient.status !== "queued")).toEqual([]);
  expect(status).toBe("completed");
  // A name is put in as it is: it cannot fill in anything of its own.
  const subjects = recipients.map(({ subject }) => subject);
  expect(subjects).toContain("News for {{unsubscribe_url}}");
  expect(subjects).toContain("News for <script>");
});

test("a contact whose email cannot be made is marked as failed, and holds nobody up", async () => {
  const log = spyOn(console, "error").mockImplementation(() => undefined);
  const { recipients, status } = await broadcast("{{name}}");
  expect(log).not.toHaveBeenCalled();
  log.mockRestore();
  expect(status).toBe("completed");
  const usable = NAMES.filter(([, good]) => good).length;
  expect(recipients.filter((recipient) => recipient.status === "queued")).toHaveLength(usable);
  const failed = recipients.filter((recipient) => recipient.status === "failed");
  expect(failed).toHaveLength(NAMES.length - usable);
  expect(new Set(failed.map(({ failureCode }) => failureCode))).toEqual(
    new Set(["email_validation_error"]),
  );
});

test("a template that wants what no broadcast has is refused before anybody is mailed", async () => {
  const audience = await createAudience({ ...actor, payload: { name: "Variables" } });
  await createContact({ ...actor, audienceId: audience.id, payload: { email: "v@example.net" } });
  let made = 0;
  const templateOf = async (text: string, required: string[] = []) => {
    const { id: templateId } = await createTemplate({
      ...actor,
      payload: { name: `Variables ${(made += 1)}`, required_variables: required, subject: "Hi", text },
    });
    await publishTemplate({ ...actor, templateId });
    return templateId;
  };
  const make = (template_id: string, refuseBlankVariables = false) =>
    createBroadcast({
      payload: {
        audience_id: audience.id,
        from: "news@sender.example.com",
        name: "Variables",
        scheduled_for: "2090-01-01T00:00:00Z",
        template_id,
      },
      principal: { ...actor, apiKeyId: null, environment: "live", scopes: null },
      refuseBlankVariables,
    });
  const refusal = (name: string) => ({
    code: "VALIDATION_ERROR",
    issues: [{ field: "variables", message: expect.stringContaining(`cannot fill in ${name}. They have name`) }],
  });

  // Required, it would fail for everybody. Otherwise it is only blank, which the
  // API allows and the console, where somebody can still change it, does not.
  const required = await templateOf("Hi {{first_name}}", ["first_name"]);
  await expect(make(required)).rejects.toMatchObject(refusal("first_name"));
  const blank = await templateOf("Hi {{contact.plan}}, {{first_name}}");
  await expect(make(blank, true)).rejects.toMatchObject(refusal("contact.plan, first_name"));
  const { id: broadcastId } = await make(blank);
  await expect(
    updateScheduledBroadcast({ ...actor, broadcastId, payload: { template_id: required } }),
  ).rejects.toMatchObject(refusal("first_name"));

  const everything = "{{name}} {{email}} {{contact.name}} {{contact.email}} {{unsubscribe_url}}";
  await make(await templateOf(everything, ["name", "contact.email"]), true);
});
