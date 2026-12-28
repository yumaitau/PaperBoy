import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { safeConsoleErrorMessage } from "../src/lib/console-flash.ts";

test("console server actions and pages enforce auth, size caps, revalidation, and accessibility", async () => {
  const [
    sharePage,
    previewActions,
    settingsActions,
    inviteActions,
    orgActions,
    orgPage,
    audienceActions,
    broadcastActions,
    broadcastPage,
    sendActions,
    logActions,
    logTable,
  ] = await Promise.all([
    readFile(new URL("../src/app/share/[token]/page.tsx", import.meta.url), "utf8"),
    readFile(
      new URL("../src/app/app/templates/[templateId]/preview/actions.ts", import.meta.url),
      "utf8",
    ),
    readFile(new URL("../src/app/app/settings/actions.ts", import.meta.url), "utf8"),
    readFile(
      new URL("../src/app/(auth)/invite/[invitationId]/actions.ts", import.meta.url),
      "utf8",
    ),
    readFile(new URL("../src/app/app/organization/actions.ts", import.meta.url), "utf8"),
    readFile(new URL("../src/app/app/organization/page.tsx", import.meta.url), "utf8"),
    readFile(new URL("../src/app/app/audiences/actions.ts", import.meta.url), "utf8"),
    readFile(new URL("../src/app/app/broadcasts/actions.ts", import.meta.url), "utf8"),
    readFile(new URL("../src/app/app/broadcasts/page.tsx", import.meta.url), "utf8"),
    readFile(new URL("../src/app/app/send/actions.ts", import.meta.url), "utf8"),
    readFile(new URL("../src/app/app/logs/actions.ts", import.meta.url), "utf8"),
    readFile(new URL("../src/app/app/logs/message-log-table.tsx", import.meta.url), "utf8"),
  ]);

  // Share page catches missing share signing configuration instead of returning 500
  assert.match(sharePage, /ShareConfigurationError/);

  // Template preview authenticates and checks byte size before JSON.parse
  const previewFn = previewActions.slice(
    previewActions.indexOf("export async function previewTemplateAction"),
  );
  const authIdx = previewFn.indexOf("requireOrganization()");
  const sizeIdx = previewFn.indexOf("MAX_TEMPLATE_DATA_BYTES");
  const parseIdx = previewFn.indexOf("JSON.parse(rawData)");
  assert.ok(authIdx > 0 && sizeIdx > authIdx && parseIdx > sizeIdx);

  // Settings and invite-accept actions revalidate app layout
  assert.match(settingsActions, /revalidatePath\("\/app", "layout"\)/);
  assert.match(inviteActions, /revalidatePath\("\/app", "layout"\)/);

  // Organization mutations revalidate paths before redirecting
  assert.match(orgActions, /switchOrganizationAction[\s\S]*revalidatePath\("\/app", "layout"\)/);
  assert.match(orgActions, /renameOrganizationAction[\s\S]*revalidatePath\("\/app", "layout"\)/);
  assert.match(orgActions, /updateRateLimitsAction[\s\S]*revalidatePath\("\/app\/organization"\)/);
  assert.match(orgActions, /updateOpenTrackingAction[\s\S]*revalidatePath\("\/app\/organization"\)/);
  assert.match(
    orgActions,
    /updateDefaultOutboundProviderAction[\s\S]*revalidatePath\("\/app\/send"\)/,
  );

  // Audience and suppression imports check permissions before buffering/decoding uploaded files
  const importSection = audienceActions.slice(
    audienceActions.indexOf("export async function importContactsAction"),
  );
  assert.ok(
    importSection.indexOf("await context()") < importSection.indexOf('can(actor.role, "audiences.manage")') &&
      importSection.indexOf('can(actor.role, "audiences.manage")') < importSection.indexOf("upload.arrayBuffer()"),
  );
  const suppressionActions = await readFile(
    new URL("../src/app/app/suppressions/actions.ts", import.meta.url),
    "utf8",
  );
  const suppressionImportSection = suppressionActions.slice(
    suppressionActions.indexOf("export async function importSuppressionsAction"),
  );
  assert.ok(
    suppressionImportSection.indexOf('can(organization.role, "suppressions.manage")') > 0 &&
      suppressionImportSection.indexOf('can(organization.role, "suppressions.manage")') <
        suppressionImportSection.indexOf("upload.arrayBuffer()"),
  );

  // Broadcast update checks broadcasts.control and validates UUID/dot/slash IDs before parsing schedules
  const updateBroadcastSection = broadcastActions.slice(
    broadcastActions.indexOf("export async function updateBroadcastAction"),
    broadcastActions.indexOf("function testSendErrorMessage"),
  );
  const controlPermIdx = updateBroadcastSection.indexOf('can(organization.role, "broadcasts.control")');
  const dotGuardIdx = updateBroadcastSection.indexOf('broadcastId === ".."');
  const slashGuardIdx = updateBroadcastSection.indexOf("/[/\\\\]/.test(broadcastId)");
  const uuidGuardIdx = updateBroadcastSection.indexOf("!/^[0-9a-f]{8}-");
  const scheduleParseIdx = updateBroadcastSection.indexOf("parseNaturalLanguageSchedule");
  assert.ok(
    controlPermIdx > 0 &&
      dotGuardIdx > controlPermIdx &&
      slashGuardIdx > dotGuardIdx &&
      uuidGuardIdx > slashGuardIdx &&
      scheduleParseIdx > uuidGuardIdx,
  );

  // Cross-page cache revalidation for related console views
  const [domainActions, apiKeyActions, logsPage] = await Promise.all([
    readFile(new URL("../src/app/app/domains/actions.ts", import.meta.url), "utf8"),
    readFile(new URL("../src/app/app/api-keys/actions.ts", import.meta.url), "utf8"),
    readFile(new URL("../src/app/app/logs/page.tsx", import.meta.url), "utf8"),
  ]);
  assert.match(domainActions, /revalidatePath\("\/app\/broadcasts"\)/);
  assert.match(orgActions, /removeMemberAction[\s\S]*revalidatePath\("\/app\/api-keys"\)/);
  assert.match(suppressionActions, /revalidatePath\("\/app\/audiences"\)/);
  assert.match(apiKeyActions, /rawTtl === null \|\| rawTtl === "" \? "never" : rawTtl/);
  assert.match(logsPage, /includeCounts:\s*false/);
  assert.match(logsPage, /id="log-query"[\s\S]*maxLength=\{200\}/);
  const authForm = await readFile(
    new URL("../src/components/auth-form.tsx", import.meta.url),
    "utf8",
  );
  assert.match(authForm, /id="name"[\s\S]*maxLength=\{120\}/);
  assert.match(authForm, /id="email"[\s\S]*maxLength=\{320\}/);

  // Broadcasts and console send surface specific domain errors
  assert.match(broadcastActions, /TEMPLATE_NOT_PUBLISHED/);
  assert.match(broadcastPage, /"template-not-published"/);
  assert.match(broadcastActions, /RECIPIENT_SUPPRESSED/);
  assert.match(sendActions, /RECIPIENT_SUPPRESSED/);

  // Log dispatch revalidates logs, passes actorUserId, and message drawer restores focus
  assert.match(logActions, /revalidatePath\("\/app\/logs"\)/);
  assert.match(logActions, /actorUserId:\s*session\.user\.id/);
  assert.match(logActions, /error instanceof AuthorizationError/);
  assert.match(logActions, /typeof messageId !== "string"/);
  assert.match(previewActions, /typeof templateId !== "string"/);
  assert.match(orgActions, /if \(value === null\) return null;\s*if \(typeof value !== "string"/);
  assert.match(logTable, /triggerElement/);
  assert.match(logTable, /trigger\.focus\(\)/);

  // Organization tables declare column header scope for screen readers
  assert.doesNotMatch(orgPage, /<th>/);

  // Remaining console tables declare scope="col", parallelize independent loads, and bound query errors
  const [apiKeysPage, audiencesPage, suppressionsPage] = await Promise.all([
    readFile(new URL("../src/app/app/api-keys/page.tsx", import.meta.url), "utf8"),
    readFile(new URL("../src/app/app/audiences/page.tsx", import.meta.url), "utf8"),
    readFile(new URL("../src/app/app/suppressions/page.tsx", import.meta.url), "utf8"),
  ]);
  assert.doesNotMatch(apiKeysPage, /<th>/);
  assert.match(apiKeysPage, /safeConsoleErrorMessage/);
  assert.doesNotMatch(audiencesPage, /<th>/);
  assert.match(audiencesPage, /UUID_PATTERN\.test\(rawRequestedAudience\)/);
  assert.match(audiencesPage, /Promise\.all\(\[\s*canReadSegments/);
  assert.doesNotMatch(suppressionsPage, /<th>/);

  assert.equal(safeConsoleErrorMessage(undefined), null);
  assert.equal(safeConsoleErrorMessage("   \r\n  "), null);
  assert.equal(safeConsoleErrorMessage("Bad\r\ninput"), "Bad input");
  const truncated = safeConsoleErrorMessage(`${"a".repeat(299)}🚀tail`);
  assert.ok(truncated && truncated.endsWith("…") && truncated.isWellFormed());

  // Unexpected errors in console and public server actions degrade gracefully
  const [templateActions, unsubscribeActions, unsubscribePage, invitePage, broadcastWorkspace] =
    await Promise.all([
      readFile(new URL("../src/app/app/templates/actions.ts", import.meta.url), "utf8"),
      readFile(new URL("../src/app/unsubscribe/actions.ts", import.meta.url), "utf8"),
      readFile(new URL("../src/app/unsubscribe/page.tsx", import.meta.url), "utf8"),
      readFile(new URL("../src/app/(auth)/invite/[invitationId]/page.tsx", import.meta.url), "utf8"),
      readFile(
        new URL("../src/components/broadcasts/broadcast-preview-workspace.tsx", import.meta.url),
        "utf8",
      ),
    ]);
  assert.match(templateActions, /MAX_REQUIRED_VARIABLES_RAW_CHARS/);
  assert.match(templateActions, /MAX_REQUIRED_VARIABLES_LINES/);
  assert.match(templateActions, /can\(organization\.role,\s*"templates\.create"\)/);
  assert.match(templateActions, /can\(organization\.role,\s*"templates\.update"\)/);
  assert.match(previewActions, /The template preview could not be rendered\./);
  assert.match(settingsActions, /\/app\/settings\?error=save-failed/);
  assert.match(orgActions, /\/app\/organization\?error=unexpected/);
  assert.match(orgPage, /unexpected:/);
  assert.match(broadcastPage, /unexpected:/);
  assert.match(broadcastWorkspace, /unexpected:/);
  assert.match(inviteActions, /error=failed/);
  assert.match(invitePage, /error === "failed"/);
  assert.match(unsubscribeActions, /\/unsubscribe\?status=error/);
  assert.match(unsubscribePage, /status === "error"/);
  for (const [label, source] of [
    ["domains/actions.ts", domainActions],
    ["send/actions.ts", sendActions],
    ["api-keys/actions.ts", apiKeyActions],
    ["templates/actions.ts", templateActions],
    ["audiences/actions.ts", audienceActions],
    ["suppressions/actions.ts", suppressionActions],
    ["broadcasts/actions.ts", broadcastActions],
    ["invite/actions.ts", inviteActions],
    ["unsubscribe/actions.ts", unsubscribeActions],
  ]) {
    assert.doesNotMatch(
      source,
      /\bthrow error;/,
      `${label} must map unexpected errors gracefully instead of rethrowing raw`,
    );
  }

  // Batch 94 hardening: membership/unsubscribe error codes, preview sync & input bounds,
  // SES tested-domain summary, stale-domain filter drop, and no-referrer on downloads
  const [mimeRoute, overviewExportRoute, openApiReference] =
    await Promise.all([
      readFile(
        new URL("../src/app/app/logs/[messageId]/mime/route.ts", import.meta.url),
        "utf8",
      ),
      readFile(
        new URL("../src/app/app/overview/export/route.ts", import.meta.url),
        "utf8",
      ),
      readFile(
        new URL("../src/components/docs/openapi-reference.tsx", import.meta.url),
        "utf8",
      ),
    ]);
  assert.match(
    broadcastActions,
    /error instanceof AudienceError[\s\S]*MEMBERSHIP_REQUIRED[\s\S]*return "forbidden"/,
  );
  assert.match(
    broadcastActions,
    /error instanceof TemplateError[\s\S]*MEMBERSHIP_REQUIRED[\s\S]*return "forbidden"/,
  );
  assert.match(broadcastWorkspace, /"unsubscribe-unavailable":/);
  assert.match(broadcastWorkspace, /id="broadcast-test-to"[\s\S]*maxLength=\{320\}/);
  assert.match(broadcastWorkspace, /id="broadcast-edit-from"[\s\S]*maxLength=\{320\}/);
  assert.match(broadcastWorkspace, /persistedVersion !== shown\.persistedVersion/);
  assert.match(
    orgPage,
    /\(providerSending === "true" \|\| providerSending === "false"\)/,
  );
  assert.match(
    orgPage,
    /testedSesDomains\.length === 0[\s\S]*` Verified domains \(\$\{testedSesDomainCount\}\)\.`/,
  );
  assert.match(logsPage, /domain:\s*selectedDomain \|\| undefined/);
  assert.match(audiencesPage, /Math\.max\(0, selected\.contactCount - selected\.activeContactCount\)/);
  assert.match(mimeRoute, /"Referrer-Policy":\s*"no-referrer"/);
  assert.match(mimeRoute, /\.slice\(0,\s*64\)/);
  assert.match(overviewExportRoute, /"Referrer-Policy":\s*"no-referrer"/);
  assert.match(openApiReference, /id="openapi-filter"[\s\S]*maxLength=\{200\}/);

  // Batch 101 hardening: consistent MEMBERSHIP_REQUIRED messages across all console actions,
  // bounded providerDomains split, UUID pre-check on send page, safe avatar URLs, and noreferrer on external doc links
  const [sendPage, sidebar, docsPage] = await Promise.all([
    readFile(new URL("../src/app/app/send/page.tsx", import.meta.url), "utf8"),
    readFile(new URL("../src/components/dashboard/dashboard-sidebar.tsx", import.meta.url), "utf8"),
    readFile(new URL("../src/app/app/docs/page.tsx", import.meta.url), "utf8"),
  ]);
  for (const [label, source] of [
    ["broadcasts/actions.ts", broadcastActions],
    ["templates/[templateId]/preview/actions.ts", previewActions],
    ["audiences/actions.ts", audienceActions],
    ["suppressions/actions.ts", suppressionActions],
    ["templates/actions.ts", templateActions],
    ["api-keys/actions.ts", apiKeyActions],
  ]) {
    assert.match(
      source,
      /MEMBERSHIP_REQUIRED/,
      `${label} must map MEMBERSHIP_REQUIRED explicitly`,
    );
  }
  assert.match(broadcastWorkspace, /"template-not-found":/);
  assert.match(broadcastWorkspace, /"template-not-published":/);
  assert.match(orgPage, /providerDomains\.length <= 6_000[\s\S]*\.split\(",", 20\)/);
  assert.match(sendPage, /UUID_PATTERN\.test\(input\.messageId\)/);
  assert.match(sidebar, /safeAvatarSrc\(image\)/);
  assert.match(docsPage, /rel="noreferrer"/);
});
