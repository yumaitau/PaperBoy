/**
 * Makes it safe to take the database back to an earlier moment. See
 * docs/restoring.md, which says when to run each step.
 *
 *   bun scripts/restore.mjs before 2026-12-27T01:30:00Z   # SQL to run before
 *   bun scripts/restore.mjs after saved.json              # batch to run after
 *
 * On its own, a restored database sends again whatever was waiting back then,
 * and forgets every opt-out since. Nothing here connects to anything.
 */
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

/** D1 takes strings of up to 2,000,000 bytes. */
const MAX_PARAMETER_BYTES = 1_900_000;
const UNFINISHED_EMAIL = "('queued', 'sending')";
/** D1 goes back to the nearest point it has at or before the time asked for. */
const MARGIN_MS = 60 * 60 * 1000;

/** What to save, given when to go back to. Each row says what kind it is. */
function saved(moment) {
  const since = moment - MARGIN_MS;
  return [
    `select 'suppression' as kind, org_id as org, email, reason, created_at as at from email_suppressions where updated_at >= ${since}`,
    `select distinct 'opt_out' as kind, org_id as org, email, unsubscribed_at as at from contacts where unsubscribed_at >= ${since}`,
    // Emails from before that moment: those still waiting, and those dealt with since.
    `select 'waiting' as kind, id from messages where created_at <= ${moment} and status in ${UNFINISHED_EMAIL}`,
    `select 'settled' as kind, id from messages where created_at <= ${moment} and updated_at >= ${since} and status not in ${UNFINISHED_EMAIL}`,
    `select 'broadcast' as kind, id, updated_at as at from broadcasts where updated_at >= ${since}`,
    `select 'known_broadcast' as kind, id from broadcasts where created_at <= ${moment}`,
    // Accepted, not sent yet, and gone once restored. Not the emails of a
    // broadcast, since the broadcast itself is listed.
    `select 'lost' as kind, id, 'email lost' as look_at, "to" ->> 0 || ': ' || subject as what from messages where created_at >= ${since} and status in ${UNFINISHED_EMAIL} and id not in (select message_id from broadcast_recipients where message_id is not null)`,
    `select 'lost' as kind, id, 'broadcast lost' as look_at, name as what from broadcasts where created_at >= ${since} and status in ('scheduled', 'running', 'paused')`,
    `select 'org' as kind, id from orgs`,
    `select 'key' as kind, id from api_keys where revoked_at is null and deleted_at is null`,
    `select 'invite' as kind, id from org_invites where accepted_at is null and revoked_at is null`,
    `select 'member' as kind, org_id || ' ' || user_id as id from org_members`,
    `select 'webhook' as kind, id from webhook_endpoints where enabled`,
  ];
}

export function beforeSql(time) {
  const moment = /^\d{4}-\d\d-\d\dT\d\d:\d\d(:\d\d(\.\d+)?)?(Z|[+-]\d\d:\d\d)$/.test(time ?? "")
    ? Date.parse(time)
    : NaN;
  if (!Number.isFinite(moment)) {
    throw new Error("Give the time with its zone, such as 2026-12-27T01:30:00Z.");
  }
  if (moment > Date.now()) throw new Error("That time is in the future.");
  const queries = saved(moment);
  // Shows, afterwards, that every row arrived.
  const count = queries.map((query) => `(select count(*) from (${query}))`).join(" + ");
  return [...queries, `select 'end' as kind, ${count} as count`].join(";\n");
}

/** The saved rows by kind, wherever they are in what the CLI printed. */
function readSaved(output) {
  const rows = {};
  let count = 0;
  let expected;
  (function visit(value) {
    if (value === null || typeof value !== "object") return;
    if (typeof value.kind === "string") {
      if (value.kind === "end") expected = value.count;
      else {
        count += 1;
        (rows[value.kind] ??= []).push(value);
      }
      return;
    }
    Object.values(value).forEach(visit);
  })(output);
  if (count !== expected) {
    throw new Error(
      `The saved file is not complete (${count} of ${expected ?? "?"} rows). Run the first step again; restore nothing until it is.`,
    );
  }
  return (kind) => rows[kind] ?? [];
}

/** Split into JSON arrays that each fit in one parameter. */
function parameters(items) {
  if (items.length === 0) return [];
  const chunks = [[]];
  let bytes = 2;
  for (const item of items) {
    const size = Buffer.byteLength(JSON.stringify(item)) + 1;
    if (bytes + size > MAX_PARAMETER_BYTES) {
      chunks.push([]);
      bytes = 2;
    }
    chunks.at(-1).push(item);
    bytes += size;
  }
  return chunks.map((chunk) => JSON.stringify(chunk));
}

export function afterBatch(output, now = Date.now()) {
  const kept = readSaved(output);
  const ids = (kind) => kept(kind).map(({ id }) => id);
  const batch = [];
  const run = (sql, params = []) => batch.push({ params, sql });
  const LISTED = "(select value from json_each(?))";

  // People who opted out, and addresses that bounced, in the meantime.
  for (const chunk of parameters(kept("suppression").map((row) => ({ ...row, id: randomUUID() })))) {
    run(
      `insert into email_suppressions (id, org_id, email, reason, created_at, updated_at)
       select value ->> 'id', value ->> 'org', value ->> 'email', value ->> 'reason', value ->> 'at', ${now}
       from json_each(?) where value ->> 'org' in (select id from orgs)
       on conflict (org_id, email) do update set reason = excluded.reason, updated_at = excluded.updated_at`,
      [chunk],
    );
  }
  for (const chunk of parameters(kept("opt_out"))) {
    run(
      `update contacts set unsubscribed_at = saved.value ->> 'at', updated_at = ${now}
       from json_each(?) as saved
       where contacts.org_id = saved.value ->> 'org' and contacts.email = saved.value ->> 'email'
         and contacts.unsubscribed_at is null`,
      [chunk],
    );
  }

  // Whoever or whatever was shut out in the meantime stays shut out, unless the
  // whole organisation was gone.
  const shutOut = (id, kind) => ({
    params: [JSON.stringify(ids(kind)), JSON.stringify(ids("org"))],
    where: `${id} not in ${LISTED} and org_id in ${LISTED}`,
  });

  // Broadcasts that went out, or were changed or deleted, in the meantime. First, so that
  // their recipients are never pending in one that runs.
  const cancelled = `(select id from broadcasts where status = 'cancelled' and cancelled_at = ${now})`;
  const cancel = (where, params) =>
    run(
      `update broadcasts set status = 'cancelled', cancelled_at = ${now}, updated_at = ${now} where ${where}`,
      params,
    );
  cancel(`status = 'running' or (status = 'scheduled' and scheduled_for <= ${now})`);
  for (const chunk of parameters(kept("broadcast"))) {
    cancel(
      `status in ('scheduled', 'paused') and exists (select 1 from json_each(?) as saved
         where saved.value ->> 'id' = broadcasts.id and saved.value ->> 'at' <> broadcasts.updated_at)`,
      [chunk],
    );
  }
  const deleted = shutOut("id", "known_broadcast");
  cancel(`status in ('scheduled', 'paused') and ${deleted.where}`, deleted.params);
  run(
    `update broadcast_recipients set status = 'cancelled', processed_at = ${now}, updated_at = ${now}
     where status in ('pending', 'processing') and broadcast_id in ${cancelled}`,
  );

  // Emails that were due have gone out, unless they were still waiting. Failed
  // ones can be sent again by hand.
  const fail = (where, params) =>
    run(
      `update messages set status = 'failed', failed_at = ${now}, updated_at = ${now},
         worker_id = null, lease_expires_at = null, last_error_code = 'database_restored',
         failure_reason = 'The database was taken back to before this email was sent. It has probably been delivered, so check before you send it again.'
       where status in ${UNFINISHED_EMAIL} and ${where}`,
      params,
    );
  fail(`next_attempt_at <= ${now}`);
  for (const chunk of parameters(ids("settled"))) fail(`id in ${LISTED}`, [chunk]);
  for (const chunk of parameters(ids("waiting"))) {
    run(
      `update messages set status = 'queued', failed_at = null, last_error_code = null, failure_reason = null
       where last_error_code = 'database_restored' and failed_at = ${now} and id in ${LISTED}`,
      [chunk],
    );
  }

  const keys = shutOut("id", "key");
  run(`update api_keys set revoked_at = ${now} where revoked_at is null and ${keys.where}`, keys.params);
  const invites = shutOut("id", "invite");
  run(
    `update org_invites set revoked_at = ${now}, updated_at = ${now}
     where accepted_at is null and revoked_at is null and ${invites.where}`,
    invites.params,
  );
  run("delete from sessions");
  run("delete from verifications");

  // Printed for whoever restores: what they need to look at themselves.
  run(`select 'emails not sent again' as look_at, count(*) as what from messages where last_error_code = 'database_restored' and failed_at = ${now}`);
  for (const chunk of parameters(kept("lost"))) {
    run(
      `select value ->> 'look_at' as look_at, value ->> 'what' as what from json_each(?)
       where value ->> 'id' not in (select id from messages) and value ->> 'id' not in (select id from broadcasts)`,
      [chunk],
    );
  }
  run(`select 'cancelled broadcast' as look_at, name as what from broadcasts where id in ${cancelled}`);
  run(`select 'revoked API key' as look_at, name as what from api_keys where revoked_at = ${now}`);
  const members = shutOut("org_members.org_id || ' ' || org_members.user_id", "member");
  run(
    `select 'member again' as look_at, users.email || ' in ' || orgs.name as what
     from org_members join users on users.id = org_members.user_id join orgs on orgs.id = org_members.org_id
     where ${members.where}`,
    members.params,
  );
  const webhooks = shutOut("id", "webhook");
  run(
    `select 'webhook again' as look_at, url as what from webhook_endpoints where enabled and ${webhooks.where}`,
    webhooks.params,
  );
  return batch;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const [step, argument] = process.argv.slice(2);
  try {
    if (step === "before") console.log(beforeSql(argument));
    else if (step === "after" && argument) {
      console.log(JSON.stringify(afterBatch(JSON.parse(readFileSync(argument, "utf8")))));
    } else {
      throw new Error("Usage: bun scripts/restore.mjs before <time> | after <saved file>");
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
