import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import {
  OrganizationInviteEmailError,
  organizationInviteAcceptUrl,
  organizationInviteFromAddress,
  organizationInviteMessage,
  queueOrganizationInviteEmail,
  selectInviteSendingDomain,
} from "../src/lib/organization-invite-email.ts";
import { configuredPasskeys } from "../src/lib/passkey-configuration.ts";

const invitationId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const invitationToken = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const orgId = "11111111-1111-4111-8111-111111111111";

test("invite email prefers a verified domain that matches the recipient", () => {
  assert.equal(
    selectInviteSendingDomain(
      ["first.example.com", "mail.example.com"],
      "ada@mail.example.com",
    ),
    "mail.example.com",
  );
  assert.equal(
    selectInviteSendingDomain(["first.example.com"], "ada@example.net"),
    "first.example.com",
  );
  assert.equal(selectInviteSendingDomain([], "ada@example.net"), null);
  assert.equal(
    selectInviteSendingDomain(
      ["first.example.com", "mail.example.com"],
      '"ops@team"@mail.example.com',
    ),
    "mail.example.com",
  );
});

test("invite message is a live PaperBoy letter the recipient can accept", () => {
  const message = organizationInviteMessage({
    acceptUrl: `https://paperboy.example/invite/${invitationId}`,
    from: organizationInviteFromAddress("mail.example.com"),
    invitationId,
    orgName: "Harbour Press",
    role: "admin",
    to: "ada@example.net",
  });

  assert.equal(message.from, "PaperBoy <invites@mail.example.com>");
  assert.equal(message.to, "ada@example.net");
  assert.equal(message.subject, "You're invited to Harbour Press");
  assert.match(message.text, new RegExp(`/invite/${invitationId}`));
  assert.match(message.html, /Harbour Press/);
  assert.deepEqual(message.tags, [
    { name: "invitation_id", value: invitationId },
    { name: "organization_invite", value: "1" },
  ]);
});

test("invite accept URL is a public invitation link", () => {
  assert.equal(
    organizationInviteAcceptUrl(invitationId, "https://paperboy.example"),
    `https://paperboy.example/invite/${invitationId}`,
  );
  assert.equal(
    organizationInviteAcceptUrl(invitationId, "http://127.0.0.1:3000"),
    `http://127.0.0.1:3000/invite/${invitationId}`,
  );
  assert.throws(
    () => organizationInviteAcceptUrl(invitationId, ""),
    (error) =>
      error instanceof OrganizationInviteEmailError &&
      error.code === "ACCEPT_URL_UNAVAILABLE",
  );
  for (const invalidBase of [
    "http://paperboy.example",
    "ftp://paperboy.example",
    "javascript:alert(1)",
    "https://user:pass@paperboy.example",
    "https://paperboy.example?next=evil",
    "https://paperboy.example#frag",
    " https://paperboy.example",
    "https://paperboy.example\n",
    "https://paperboy.example\t/path",
  ]) {
    assert.throws(
      () => organizationInviteAcceptUrl(invitationId, invalidBase),
      (error) =>
        error instanceof OrganizationInviteEmailError &&
        error.code === "ACCEPT_URL_UNAVAILABLE",
    );
  }
  const previousNodeEnv = process.env.NODE_ENV;
  try {
    process.env.NODE_ENV = "production";
    assert.throws(
      () => organizationInviteAcceptUrl(invitationId, "http://127.0.0.1:3000"),
      (error) =>
        error instanceof OrganizationInviteEmailError &&
        error.code === "ACCEPT_URL_UNAVAILABLE",
    );
  } finally {
    if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previousNodeEnv;
  }
  const quoted = organizationInviteMessage({
    acceptUrl: `https://paperboy.example/invite/${invitationId}`,
    from: organizationInviteFromAddress("mail.example.com"),
    invitationId,
    orgName: "O'Brien's <Lab>",
    role: "admin",
    to: "ada@example.net",
  });
  assert.match(quoted.html, /O&#39;Brien&#39;s &lt;Lab&gt;/);
  assert.throws(
    () => configuredPasskeys({ PAPERBOY_PASSKEY_ORIGIN: "ws://localhost:3000" }),
    /HTTPS origin/,
  );
});

test("queueing an invite email uses a ready sender and live principal", async () => {
  const queued = [];
  const result = await queueOrganizationInviteEmail(
    {
      actorUserId: "user-one",
      email: "ada@example.net",
      invitationId,
      invitationToken,
      orgId,
      orgName: "Harbour Press",
      role: "member",
    },
    {
      acceptUrl: (id) => `https://paperboy.example/invite/${id}`,
      queue: async (input) => {
        queued.push(input);
        return { id: "message-1" };
      },
      readyDomains: async () => ["mail.example.com"],
    },
  );

  assert.equal(result.id, "message-1");
  assert.equal(queued.length, 1);
  assert.equal(queued[0].payload.from, "PaperBoy <invites@mail.example.com>");
  assert.equal(
    queued[0].payload.text.includes(`/invite/${invitationToken}`),
    true,
  );
  assert.equal(queued[0].payload.text.includes(`/invite/${invitationId}`), false);
  assert.deepEqual(queued[0].payload.tags, [{ name: "invitation_id", value: invitationId }, { name: "organization_invite", value: "1" }]);
  assert.equal(queued[0].principal.environment, "live");
  assert.equal(queued[0].principal.orgId, orgId);
});

test("organization invite UI queues a live email instead of saving silently", async () => {
  const [page, actions] = await Promise.all([
    readFile(
      new URL("../src/app/app/organization/page.tsx", import.meta.url),
      "utf8",
    ),
    readFile(
      new URL("../src/app/app/organization/actions.ts", import.meta.url),
      "utf8",
    ),
  ]);

  assert.doesNotMatch(page, /No email is sent in v1/);
  assert.match(page, /Send invitation/);
  assert.match(page, /href="\/app\/logs"/);
  assert.match(actions, /inviteAndEmailOrganizationMember/);
  assert.match(actions, /queuedId/);

  const shared = await readFile(
    new URL("../src/lib/organization-invites.ts", import.meta.url),
    "utf8",
  );
  assert.match(shared, /queueOrganizationInviteEmail/);
  assert.match(shared, /listOrganizationInvitationsForActor/);
});

test("invite email cannot queue without a ready sender", async () => {
  await assert.rejects(
    () =>
      queueOrganizationInviteEmail(
        {
          actorUserId: "user-one",
          email: "ada@example.net",
          invitationId,
          orgId,
          orgName: "Harbour Press",
          role: "member",
        },
        {
          acceptUrl: (id) => `https://paperboy.example/invite/${id}`,
          queue: async () => ({ id: "message-1" }),
          readyDomains: async () => [],
        },
      ),
    (error) =>
      error instanceof OrganizationInviteEmailError &&
      error.code === "SENDER_UNAVAILABLE",
  );
});
