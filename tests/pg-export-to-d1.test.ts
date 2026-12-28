import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { convert, decodeCopyText } from "../scripts/pg-export-to-d1";
import { applyLocalMigrations, openLocalDatabase } from "../src/db/local";

test("decodeCopyText reverses PostgreSQL COPY escapes", () => {
  assert.equal(decodeCopyText("a\\\\b\\nc\\td\\re"), "a\\b\nc\td\re");
});

test("pg-export-to-d1 splits multi-column oversized multibyte rows safely under D1 limits", () => {
  const dir = mkdtempSync(join(tmpdir(), "paperboy-pg-d1-"));
  const local = openLocalDatabase();
  try {
    applyLocalMigrations(local.sqlite);
    const orgId = "11111111-1111-4111-8111-111111111111";
    const templateId = "22222222-2222-4222-8222-222222222222";
    const now = "2026-08-24T00:00:00.000Z";

    // Two large columns containing 4-byte emoji + single quotes so each column
    // expands well past 100 KB when SQL-quoted.
    const bigHtml = `<p>${"📬'".repeat(22_000)}</p>`;
    const bigText = `${"文'".repeat(22_000)}`;

    const orgRow = {
      created_at: now,
      id: orgId,
      live_rate_limit_per_minute: null,
      name: "Export Org",
      open_tracking_enabled: false,
      outbound_provider: "smtp",
      test_rate_limit_per_minute: null,
      updated_at: now,
    };
    const templateRow = {
      created_at: now,
      html: bigHtml,
      id: templateId,
      name: "Oversized Multi-Column",
      org_id: orgId,
      published_at: null,
      published_version: null,
      react: null,
      required_variables: [],
      status: "draft",
      subject: "Export test",
      text: bigText,
      updated_at: now,
      version: 1,
    };

    writeFileSync(join(dir, "orgs.jsonl"), `${JSON.stringify(orgRow)}\r\n`, "utf8");
    writeFileSync(
      join(dir, "email_templates.jsonl"),
      `${JSON.stringify(templateRow).replaceAll("\\", "\\\\")}\r\n`,
      "utf8",
    );

    const { counts, sql } = convert(dir);
    assert.equal(counts.orgs, 1);
    assert.equal(counts.email_templates, 1);

    for (const line of sql.split("\n").filter(Boolean)) {
      assert.ok(
        Buffer.byteLength(line, "utf8") <= 90_000,
        `statement exceeded 90 KB: ${Buffer.byteLength(line, "utf8")}`,
      );
    }

    local.sqlite.exec("pragma foreign_keys = on");
    local.sqlite.transaction(() => local.sqlite.exec(sql))();

    const imported = local.sqlite
      .query("select html, text from email_templates where id = ?")
      .get(templateId) as { html: string; text: string };
    assert.equal(imported.html, bigHtml);
    assert.equal(imported.text, bigText);
  } finally {
    local.close();
    rmSync(dir, { force: true, recursive: true });
  }
});

test("pg-export-to-d1 splits oversized JSON array and object columns while satisfying json_type CHECK constraints", () => {
  const dir = mkdtempSync(join(tmpdir(), "paperboy-pg-d1-json-"));
  const local = openLocalDatabase();
  try {
    applyLocalMigrations(local.sqlite);
    const orgId = "11111111-1111-4111-8111-111111111111";
    const automationId = "33333333-3333-4333-8333-333333333333";
    const occurrenceId = "44444444-4444-4444-8444-444444444444";
    const now = "2026-08-24T00:00:00.000Z";

    const orgRow = {
      created_at: now,
      id: orgId,
      live_rate_limit_per_minute: null,
      name: "JSON Export Org",
      open_tracking_enabled: false,
      outbound_provider: "smtp",
      test_rate_limit_per_minute: null,
      updated_at: now,
    };
    const hugeSteps = [
      { event: "signup", id: "trigger-1", type: "trigger" },
      {
        config: {
          body: `Hello ${"📬'".repeat(18_000)}`,
          enabled: true,
          retries: 3,
          tag: null,
        },
        id: "step-large",
        type: "email",
      },
      ...Array.from({ length: 25 }, (_, i) => ({
        id: `step-${i}`,
        label: `Step ${i}`,
        type: "delay",
      })),
    ];
    const automationRow = {
      connections: [{ from: "trigger-1", to: "step-large" }],
      created_at: now,
      id: automationId,
      name: "Large Workflow",
      org_id: orgId,
      status: "disabled",
      steps: hugeSteps,
      trigger_event: "signup",
      updated_at: now,
    };
    const hugePayload = {
      "": "empty-key",
      "a.b": "dotted",
      'q"uote': "quoted",
      "back\\slash": "slashed",
      boolTrue: true,
      boolFalse: false,
      count: 42,
      nothing: null,
      nested: {
        items: ["x", "y", `long-${"文'".repeat(18_000)}`],
      },
      hugeText: `line1\nline2\t${"📬'".repeat(18_000)}`,
    };
    const occurrenceRow = {
      contact_email: "reader@example.net",
      created_at: now,
      event_id: null,
      id: occurrenceId,
      name: "signup",
      org_id: orgId,
      payload: hugePayload,
    };

    const copyEncode = (value: unknown) =>
      JSON.stringify(value).replaceAll("\\", "\\\\");

    writeFileSync(join(dir, "orgs.jsonl"), `${copyEncode(orgRow)}\n`, "utf8");
    writeFileSync(
      join(dir, "automations.jsonl"),
      `${copyEncode(automationRow)}\n`,
      "utf8",
    );
    writeFileSync(
      join(dir, "custom_event_occurrences.jsonl"),
      `${copyEncode(occurrenceRow)}\n`,
      "utf8",
    );

    const { counts, sql } = convert(dir);
    assert.equal(counts.automations, 1);
    assert.equal(counts.custom_event_occurrences, 1);

    for (const line of sql.split("\n").filter(Boolean)) {
      assert.ok(
        Buffer.byteLength(line, "utf8") <= 90_000,
        `statement exceeded 90 KB: ${Buffer.byteLength(line, "utf8")}`,
      );
    }

    local.sqlite.exec("pragma foreign_keys = on");
    local.sqlite.transaction(() => local.sqlite.exec(sql))();

    const importedAutomation = local.sqlite
      .query("select steps from automations where id = ?")
      .get(automationId) as { steps: string };
    assert.deepEqual(JSON.parse(importedAutomation.steps), hugeSteps);

    const importedOccurrence = local.sqlite
      .query("select payload from custom_event_occurrences where id = ?")
      .get(occurrenceId) as { payload: string };
    assert.deepEqual(JSON.parse(importedOccurrence.payload), hugePayload);
  } finally {
    local.close();
    rmSync(dir, { force: true, recursive: true });
  }
});
