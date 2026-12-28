import "./support/d1-test-env";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { installTestDatabase, type LocalDatabase } from "../src/db/local";
import {
  createTopLevelContact,
  getTopLevelContact,
  listTopLevelContacts,
  updateTopLevelContact,
} from "../src/lib/segments";
import { deleteExpiredRequestLogs } from "../src/lib/request-logs";
import { deleteExpiredWebhookRecords } from "../src/lib/retention";
import { listSuppressions } from "../src/lib/suppressions";
import { seedMember, seedOrg } from "./helpers/d1-seed";

// D1 bills rows read, and these tables grow without bound. SQLite falls back to
// reading a whole organisation when an expression or a sort hides an index.

let local: LocalDatabase;
let orgId: string;
let actorUserId: string;
beforeEach(async () => {
  local = installTestDatabase();
  orgId = await seedOrg(local.db);
  actorUserId = await seedMember(local.db, [orgId], undefined, "owner");
});
afterEach(() => local.close());

/** Query plans of the statements `run` issues that read or delete from `table`. */
async function plansFor(table: string, run: () => Promise<unknown>): Promise<string[]> {
  const sources = new Set<string>();
  const query = local.sqlite.query.bind(local.sqlite);
  local.sqlite.query = ((source: string) => {
    if (source.includes(`from "${table}"`)) sources.add(source);
    return query(source);
  }) as typeof local.sqlite.query;
  try {
    await run();
  } finally {
    local.sqlite.query = query as typeof local.sqlite.query;
  }
  return [...sources].map((source) =>
    (query(`explain query plan ${source}`).all() as { detail: string }[])
      .map((step) => step.detail)
      .join("; "),
  );
}

test("finding a contact by address seeks to it, whatever its letter case", async () => {
  const created = await createTopLevelContact({
    actorUserId,
    orgId,
    payload: { email: "Ada.Lovelace@Example.net" },
  });
  const plans = await plansFor("contacts", async () => {
    const found = await getTopLevelContact({
      actorUserId,
      contactId: "ADA.lovelace@example.net",
      orgId,
    });
    expect(found.id).toBe(created.id);
    await updateTopLevelContact({
      actorUserId,
      contactId: "ada.LOVELACE@example.net",
      orgId,
      payload: { first_name: "Ada", unsubscribed: true },
    });
  });
  // Finding the contact, setting every copy of it, and the change itself.
  expect(plans).toHaveLength(3);
  for (const plan of plans) expect(plan).toContain("(org_id=? AND email=?)");
});

test("contact and suppression lists read in index order", async () => {
  const [contacts] = await plansFor("contacts", () =>
    listTopLevelContacts({ actorUserId, orgId }),
  );
  expect(contacts).toContain("contacts_org_id_email_id_idx");
  expect(contacts).not.toContain("TEMP B-TREE");

  const [suppressions] = await plansFor("email_suppressions", () =>
    listSuppressions({ actorUserId, orgId }),
  );
  expect(suppressions).toContain("email_suppressions_org_id_updated_at_idx");
  // Only ties on updated_at are sorted, not the whole list.
  expect(suppressions).not.toContain("TEMP B-TREE FOR ORDER BY");
});

test("expiring request logs finds old rows by index", async () => {
  const [plan] = await plansFor("request_logs", () =>
    deleteExpiredRequestLogs({
      environment: { PAPERBOY_REQUEST_LOG_RETENTION_DAYS: "30" },
    }),
  );
  expect(plan).toContain(
    "SEARCH log USING INDEX request_logs_org_id_created_at_idx (org_id=? AND created_at<?)",
  );
  expect(plan).not.toContain("SCAN log");
});

test("expiring webhook records finds old rows by index", async () => {
  const [plan] = await plansFor("webhook_deliveries", () =>
    deleteExpiredWebhookRecords({
      environment: { PAPERBOY_WEBHOOK_LOG_RETENTION_DAYS: "30" },
    }),
  );
  expect(plan).toMatch(
    /USING (COVERING )?INDEX webhook_deliveries_status_next_attempt_at_created_at_idx \(status=\? AND next_attempt_at<\?\)/,
  );
  expect(plan).not.toContain("SCAN webhook_deliveries");
});
