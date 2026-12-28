/**
 * Lets somebody back in who has lost their password, or their authenticator and its
 * recovery codes. See docs/locked-out.md.
 *
 *   bun scripts/let-back-in.mjs ann@example.com [--without-authenticator] > back-in.sql
 *
 * Prints the SQL to run, and the new password apart from it. Nothing here connects
 * to anything: only whoever may write to the database can use this.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";
import { hashPassword } from "better-auth/crypto";

const quoted = (text) => `'${text.replaceAll("'", "''")}'`;

export async function letBackIn(address, { withoutAuthenticator = false } = {}) {
  const email = address?.trim().toLowerCase() ?? "";
  if (!/^[^\s@\u0000-\u001f]+@[^\s@\u0000-\u001f]+$/.test(email)) {
    throw new Error("Give the email address that they sign in with.");
  }
  const password = randomBytes(15).toString("base64url");
  const hash = quoted(await hashPassword(password));
  const user = `(select id from users where email = ${quoted(email)})`;
  const statements = [
    `update accounts set password = ${hash}, updated_at = ${Date.now()} where provider_id = 'credential' and user_id = ${user}`,
    // A sign-up that failed halfway leaves somebody without a password to replace.
    `insert into accounts (id, account_id, provider_id, user_id, password) select ${quoted(randomUUID())}, id, 'credential', id, ${hash} from users where id = ${user} and not exists (select 1 from accounts where provider_id = 'credential' and user_id = users.id)`,
    // Whoever else has the old password, or their computer, is signed out.
    `delete from sessions where user_id = ${user}`,
    `delete from verifications where value = ${user} and identifier >= 'trust-device-' and identifier < 'trust-device.'`,
    ...(withoutAuthenticator
      ? [
          `delete from two_factors where user_id = ${user}`,
          `update users set two_factor_enabled = 0 where id = ${user}`,
        ]
      : // The lock after five wrong codes would outlast the new password.
        [`update two_factors set failed_verification_count = 0, locked_until = null where user_id = ${user}`]),
    `select case when ${user} is null then 'Nobody signs in with that address. Nothing was changed.' else 'Done. They can sign in with the new password.' end as result`,
  ];
  return { password, sql: `${statements.join(";\n")};` };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const [address, ...options] = process.argv.slice(2);
  try {
    const unknown = options.find((option) => option !== "--without-authenticator");
    if (unknown) throw new Error(`There is no option ${unknown}.`);
    const { password, sql } = await letBackIn(address, { withoutAuthenticator: options.length > 0 });
    console.log(sql);
    console.error(`New password, for them alone, to change after signing in: ${password}`);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
