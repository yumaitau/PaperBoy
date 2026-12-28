import { createHmac } from "node:crypto";
import { answer, form, signInAs, signUp } from "./support/console";
import { afterEach, beforeEach, expect, test } from "bun:test";
import type { LocalDatabase } from "../src/db/local";
import { messages, orgMembers } from "../src/db/schema";
import { insertMessageEvent } from "../src/lib/message-events";
import { postgresWebhookStore } from "../src/lib/postgres-webhook-store";
import { processNextWebhook } from "../src/lib/webhook-worker-core";
import { createWebhook } from "../src/lib/webhooks";
import { installD1TestDatabase } from "./d1-test-helpers";
import { startHookServer } from "./helpers/d1-seed";

const encryptionKey = Buffer.alloc(32, 9);
const original = process.env.PAPERBOY_WEBHOOK_ENCRYPTION_KEY;
let local: LocalDatabase;
let hooks: ReturnType<typeof startHookServer>;
beforeEach(() => {
  process.env.PAPERBOY_WEBHOOK_ENCRYPTION_KEY = encryptionKey.toString("base64");
  local = installD1TestDatabase();
  hooks = startHookServer([503]);
});
afterEach(async () => {
  signInAs(null);
  await hooks.stop();
  local.close();
  if (original === undefined) delete process.env.PAPERBOY_WEBHOOK_ENCRYPTION_KEY;
  else process.env.PAPERBOY_WEBHOOK_ENCRYPTION_KEY = original;
});

/** The signature as the guide says a receiver works it out, without PaperBoy's code. */
function signedWith(secret: string, { body, headers }: (typeof hooks.received)[number]): boolean {
  const signed = `${headers.get("webhook-id")}.${headers.get("webhook-timestamp")}.${body}`;
  const key = Buffer.from(secret.replace("whsec_", ""), "base64");
  return headers.get("webhook-signature") === `v1,${createHmac("sha256", key).update(signed).digest("base64")}`;
}

test("a replaced signing secret signs everything from then on, also what was waiting", async () => {
  const { replaceSecretAction } = await import("../src/app/app/webhooks/actions");
  const owner = await signUp("Owner");
  const colleague = await signUp("Colleague");
  await local.db.insert(orgMembers).values({ orgId: owner.orgId, role: "member", userId: colleague.id });
  const { endpoint, signingSecret } = await createWebhook({
    actorUserId: owner.id,
    encryptionKey,
    orgId: owner.orgId,
    payload: { url: `${hooks.baseUrl}/events` },
  });
  const [message] = await local.db
    .insert(messages)
    .values({ from: "a@example.com", orgId: owner.orgId, subject: "Hi", textBody: "Hi", to: ["b@example.net"] })
    .returning();
  await insertMessageEvent({ messageId: message!.id, type: "queued" });
  let at = Date.now() + 1_000;
  const deliver = () =>
    processNextWebhook({
      encryptionKey,
      now: () => new Date((at += 3_600_000)),
      store: postgresWebhookStore,
      workerId: "secret-test",
    });
  // Refused once, so it waits to be tried again.
  expect((await deliver()).state).toBe("retry");
  expect(signedWith(signingSecret!, hooks.received[0]!)).toBe(true);

  const replace = async (values: Record<string, string>) =>
    JSON.parse(
      await answer(() => replaceSecretAction({ error: null, signingSecret: null }, form({ webhookId: endpoint.id, ...values }))),
    ) as { error: string | null; signingSecret: string | null };
  signInAs(owner);
  expect((await replace({})).signingSecret).toBeNull();
  expect((await replace({ confirm: "yes", webhookId: crypto.randomUUID() })).error).toContain("no longer available");
  const { signingSecret: next } = await replace({ confirm: "yes" });
  expect(next).toMatch(/^whsec_/);
  expect(next).not.toBe(signingSecret);

  expect((await deliver()).state).toBe("delivered");
  expect(signedWith(next!, hooks.received[1]!)).toBe(true);
  expect(signedWith(signingSecret!, hooks.received[1]!)).toBe(false);

  // Somebody of another organisation, and a member who may not change webhooks.
  signInAs(colleague);
  expect((await replace({ confirm: "yes" })).error).toContain("no longer available");
  const { switchOrganizationAction } = await import("../src/app/app/organization/actions");
  await answer(() => switchOrganizationAction(form({ orgId: owner.orgId })));
  expect((await replace({ confirm: "yes" })).error).toContain("does not allow");
});

test("the console makes live and test keys, and nothing else", async () => {
  const { createApiKeyAction } = await import("../src/app/app/api-keys/actions");
  signInAs(await signUp("Owner"));
  const create = async (values: Record<string, string>) =>
    JSON.parse(
      await answer(() => createApiKeyAction({ display: null, error: null, rawKey: null }, form({ name: "Shop", ttl: "never", ...values }))),
    ) as { error: string | null; rawKey: string | null };
  expect((await create({ environment: "test" })).rawKey).toStartWith("pb_test_");
  expect((await create({ environment: "live" })).rawKey).toStartWith("pb_live_");
  expect(await create({ environment: "staging" })).toMatchObject({ error: "Choose a live or a test key.", rawKey: null });
});
