/** Somebody in two organisations, with a page of each open. */
import { answer, form, signInAs, signUp, type ConsoleUser } from "./support/console";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import type { LocalDatabase } from "../src/db/local";
import { orgMembers } from "../src/db/schema";
import { installD1TestDatabase } from "./d1-test-helpers";

const APP = new URL("../src/app/app/", import.meta.url);
let local: LocalDatabase;
let ann: ConsoleUser;
let other: string;
beforeEach(async () => {
  local = installD1TestDatabase();
  ann = await signUp("Ann");
  const bob = await signUp("Bob");
  other = bob.orgId;
  await local.db.insert(orgMembers).values({ orgId: other, role: "owner", userId: ann.id });
  signInAs(ann);
});
afterEach(() => {
  signInAs(null);
  local.close();
});

/** Every action whose form names no record, with what an otherwise valid one holds. */
const forms: Record<string, Record<string, string | File>> = {
  "api-keys createApiKeyAction": { environment: "live", name: "Shop", ttl: "never" },
  "audiences createAudienceAction": { name: "Readers" },
  "audiences createSegmentAction": { name: "Buyers" },
  "broadcasts createBroadcastAction": { name: "News" },
  "organization inviteMemberAction": { email: "new@example.net", role: "admin" },
  "organization renameOrganizationAction": { name: "Ann Pty Ltd" },
  "organization updateDefaultOutboundProviderAction": { provider: "aws-ses" },
  "organization updateOpenTrackingAction": { enabled: "yes" },
  "organization updateRateLimitsAction": { live: "5", test: "50" },
  "send sendTestEmailAction": { subject: "Hi", text: "Hi", to: "new@example.net" },
  "suppressions createSuppressionAction": { email: "new@example.net", reason: "manual" },
  "suppressions importSuppressionsAction": { csv: new File(["email\nnew@example.net"], "a.csv", { type: "text/csv" }) },
  "templates createTemplateAction": { name: "News", subject: "Hi", text: "Hi" },
  "webhooks addWebhookAction": { url: "https://hooks.example.com/a" },
};
const run = async (name: string, page: string) => {
  const [folder, action] = name.split(" ") as [string, string];
  const actions = (await import(new URL(`${folder}/actions.ts`, APP).pathname)) as Record<
    string,
    (...input: unknown[]) => Promise<unknown>
  >;
  const data = form({ ...forms[name]!, pageOrganizationId: page });
  const before = /createApiKey|addWebhook/.test(action) ? [{}] : [];
  return answer(() => actions[action]!(...before, data));
};
const everything = () =>
  JSON.stringify(
    (
      local.sqlite
        .query("select name from sqlite_master where type = 'table' and name not like 'sqlite_%'")
        .all() as { name: string }[]
    ).map(({ name }) => [name, local.sqlite.query(`select * from "${name}"`).all()]),
  );

test("a form about the other organisation changes nothing in this one", async () => {
  for (const name of Object.keys(forms)) {
    const before = everything();
    expect(await run(name, other), name).toBe("/app/organization?error=switched_organization");
    expect(everything(), name).toBe(before);
    expect(await run(name, ann.orgId), name).not.toContain("switched_organization");
  }
});

test("each of those forms says which organisation it is about", () => {
  const asks = (readdirSync(APP) as string[]).flatMap((folder) => {
    let source: string;
    try {
      source = readFileSync(new URL(`${folder}/actions.ts`, APP), "utf8");
    } catch {
      return [];
    }
    return source
      .split(/^export async function /m)
      .slice(1)
      .filter((text) => /(?:requireOrganization|context)\(formData\)/.test(text))
      .map((text) => `${folder} ${/^\w+/.exec(text)![0]}`);
  });
  expect(asks.toSorted()).toEqual(Object.keys(forms).toSorted());
  for (const name of asks) {
    const [folder, action] = name.split(" ") as [string, string];
    const pages = readdirSync(new URL(`${folder}/`, APP)).filter((file) => file.endsWith(".tsx"));
    const says = pages.some((file) => {
      const source = readFileSync(new URL(`${folder}/${file}`, APP), "utf8");
      const at = source.includes("useActionState(") && source.includes(action) ? "action={formAction}" : `action={${action}}`;
      return source.split("<form").some((text) => text.includes(at) && /^[^>]*>\s*<PageOrganization /.test(text));
    });
    expect(says, name).toBe(true);
  }
});
