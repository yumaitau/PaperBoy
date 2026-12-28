/** The agent tools through the real endpoint, with a real key, compared with what the API allows. */
import "./support/d1-test-env";
import { afterEach, beforeEach, expect, test } from "bun:test";
import type { LocalDatabase } from "../src/db/local";
import { messages } from "../src/db/schema";
import { createApiKey } from "../src/lib/api-keys";
import { createSuppression } from "../src/lib/suppressions";
import { hasRemoteContent, templateBrowserPreviewDocument } from "../src/lib/template-browser-preview";
import { installD1TestDatabase } from "./d1-test-helpers";
import { seedMember, seedOrg } from "./helpers/d1-seed";

const { POST } = await import("../src/app/api/mcp/route");

let local: LocalDatabase;
let actor: { actorUserId: string; orgId: string };
beforeEach(async () => {
  local = installD1TestDatabase();
  const orgId = await seedOrg(local.db);
  actor = { actorUserId: await seedMember(local.db, [orgId], undefined, "owner"), orgId };
});
afterEach(() => local.close());

type Answer = { content: { text: string }[]; isError?: boolean; structuredContent?: Record<string, never> };
async function agent(environment: "live" | "test" = "test") {
  const { rawKey } = await createApiKey({ ...actor, environment, name: "Agent" });
  const send = async (method: string, params: object) => {
    const response = await POST(
      new Request("http://localhost/api/mcp", {
        body: JSON.stringify({ id: 1, jsonrpc: "2.0", method, params }),
        headers: {
          accept: "application/json, text/event-stream",
          authorization: `Bearer ${rawKey}`,
          "content-type": "application/json",
        },
        method: "POST",
      }),
    );
    const text = await response.text();
    const body = /^data: (.*)$/m.exec(text)?.[1] ?? text;
    return JSON.parse(body) as { error?: { message: string }; result?: never };
  };
  return {
    call: async (name: string, args: object = {}): Promise<Answer> => {
      const { error, result } = await send("tools/call", { arguments: args, name });
      return error ? { content: [{ text: error.message }], isError: true } : result!;
    },
  };
}
const data = <T>(answer: Answer) => {
  expect(answer.isError ?? false, answer.content[0]?.text).toBe(false);
  return answer.structuredContent as T;
};

test("one unusual address does not hide the suppression list", async () => {
  const { call } = await agent();
  await createSuppression({ ...actor, payload: { email: "a=b@example.com" } });
  const made = data<{ suppression: { email: string } }>(
    await call("paperboy_create_suppression", { email: "user@пример.рф" }),
  );
  expect(made.suppression.email).toBe("user@xn--e1afmkfd.xn--p1ai");
  const { suppressions } = data<{ suppressions: { email: string }[] }>(await call("paperboy_list_suppressions"));
  expect(suppressions.map(({ email }) => email).toSorted()).toEqual(["a=b@example.com", "user@xn--e1afmkfd.xn--p1ai"]);
  // What is no address at all is still refused, by the service.
  expect((await call("paperboy_create_suppression", { email: "nobody" })).isError).toBe(true);
});

test("a malformed email refuses its batch, and one that cannot be sent does not", async () => {
  const { call } = await agent();
  const email = { from: "a@example.com", subject: "Hi", text: "Hi", to: "b@example.net" };
  const { subject: _, ...untitled } = email;
  expect((await call("paperboy_send_email_batch", { emails: [email, untitled] })).isError).toBe(true);
  expect(await local.db.select().from(messages)).toEqual([]);
  const queued = data<{ data: { error?: object }[] }>(
    await call("paperboy_send_email_batch", { emails: [email, { ...email, to: "nobody" }, email] }),
  );
  expect(queued.data.map(({ error }) => !error)).toEqual([true, false, true]);
});

test("an event may have as many fields as over the API", async () => {
  const { call } = await agent();
  const payload = Object.fromEntries(Array.from({ length: 150 }, (_, index) => [`field ${index} `.padEnd(130, "x"), index]));
  data(await call("paperboy_send_event", { email: "a@example.net", event: "big", payload }));
  const tooLarge = { note: "x".repeat(300_000) };
  expect((await call("paperboy_send_event", { email: "a@example.net", event: "big", payload: tooLarge })).isError).toBe(true);
});

test("a second trigger is refused, as only one would work", async () => {
  const { call } = await agent();
  const trigger = (event: string) => ({ event, type: "trigger" });
  const create = (...steps: object[]) => call("paperboy_create_automation", { name: "Paid", steps });
  const refused = await create(trigger("order.paid"), trigger("order.refunded"));
  expect(refused.isError).toBe(true);
  expect(refused.content[0]!.text).toContain("only one trigger");
  data(await create(trigger("order.paid"), { type: "wait" }));
});

test("an invitation that was not emailed says why, and a test key why it cannot", async () => {
  const live = await agent("live");
  const invited = data<{ emailed: boolean; emailError: string }>(
    await live.call("paperboy_invite_member", { email: "new@example.net" }),
  );
  expect(invited).toMatchObject({ emailed: false, emailError: expect.stringContaining("sending domain") });
  const trial = await agent("test");
  const refused = await trial.call("paperboy_invite_member", { email: "new@example.net" });
  expect(refused.content[0]!.text).toContain("live API key");
});

test("looking at a sent email never counts as opening it, however its comments end", () => {
  const pixel = `<img src="https://m.example/o/11111111-1111-4111-8111-111111111111/${"a".repeat(43)}.gif">`;
  for (const before of ["", "<!-- a -->", "<!-->", "<!--->", "<!-- a --!>", "<!--[if !mso]><!--><p>x</p><!--<![endif]-->"]) {
    expect(templateBrowserPreviewDocument(`${before}<p>News</p>${pixel}`), before).not.toContain("/o/1111");
  }
  // Inside a comment nothing is loaded, and the comment stays whole.
  expect(templateBrowserPreviewDocument(`<!-- ${pixel} --><p>News</p>`)).toContain("/o/1111");
});

test("pictures are offered wherever an email keeps them", () => {
  for (const quote of ["", "'", '"', "&quot;", "&#34;", "&#39;", "&#x27;", "&apos;"]) {
    const address = `url(${quote}https://pictures.example/a.png${quote})`;
    expect(hasRemoteContent(`<p style='background:${address}'>`), quote).toBe(true);
  }
  expect(hasRemoteContent('<p style="background:url(&quot;cid:logo&quot;)">')).toBe(false);
});
