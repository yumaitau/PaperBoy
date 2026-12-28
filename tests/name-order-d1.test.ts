import "./support/d1-test-env";
import { afterEach, beforeEach, expect, test } from "bun:test";
import type { LocalDatabase } from "../src/db/local";
import { orgMembers, orgs, users } from "../src/db/schema";
import { createEvent, listEvents } from "../src/lib/custom-events";
import {
  createContactProperty,
  createSegment,
  createTopLevelContact,
  createTopic,
  listContactProperties,
  listSegments,
  listTopics,
} from "../src/lib/segments";
import { createTemplate, listTemplates, listTemplateSummaries } from "../src/lib/templates";
import { installD1TestDatabase, seedOrgUsers } from "./d1-test-helpers";

const { listOrganizationMembers, listUserOrganizations } = await import("../src/lib/organizations");

let local: LocalDatabase;
beforeEach(() => {
  local = installD1TestDatabase();
});
afterEach(() => local.close());

test("lists of names pay no heed to capitals", async () => {
  const actor = { actorUserId: crypto.randomUUID(), orgId: crypto.randomUUID() };
  await seedOrgUsers(local, {
    members: [{ orgId: actor.orgId, role: "owner", userId: actor.actorUserId }],
    orgs: [actor.orgId],
  });
  const names = ["Zoe", "adam", "Bea", "chris"];
  const sorted = ["adam", "Bea", "chris", "Zoe"];
  for (const name of names) {
    await createTemplate({ ...actor, payload: { name, subject: "S", text: "T" } });
    await createSegment({ ...actor, payload: { name } });
    await createTopic({ ...actor, payload: { default_subscription: "opt_in", name } });
    await createContactProperty({ ...actor, payload: { key: name, type: "string" } });
    await createEvent({ ...actor, payload: { name } });
    const [userId, orgId] = [crypto.randomUUID(), crypto.randomUUID()];
    await local.db.insert(users).values({ email: `${name}@example.com`, id: userId, name });
    await local.db.insert(orgs).values({ id: orgId, name });
    await local.db.insert(orgMembers).values([
      { orgId: actor.orgId, role: "member", userId },
      { orgId, role: "member", userId: actor.actorUserId },
    ]);
  }
  const ids = (await listSegments(actor)).map(({ id }) => ({ id }));
  const contact = await createTopLevelContact({ ...actor, payload: { email: "ann@example.net", segments: ids } });

  const lists: Record<string, string[]> = {
    "contact properties": (await listContactProperties(actor)).map(({ key }) => key),
    "custom events": (await listEvents(actor)).map(({ name }) => name),
    members: (await listOrganizationMembers(actor.orgId)).map(({ name }) => name),
    segments: (await listSegments(actor)).map(({ name }) => name),
    "segments of a contact": contact.segments.map(({ name }) => name),
    "template summaries": (await listTemplateSummaries(actor)).map(({ name }) => name),
    templates: (await listTemplates(actor)).map(({ name }) => name),
    topics: (await listTopics(actor)).map(({ name }) => name),
    workspaces: (await listUserOrganizations(actor.actorUserId)).map(({ name }) => name),
  };
  for (const [list, shown] of Object.entries(lists)) {
    expect(shown.filter((name) => names.includes(name)), list).toEqual(sorted);
  }
});
