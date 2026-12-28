import "./support/d1-test-env";
import { expect, setDefaultTimeout, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { contacts, emailSuppressions } from "../src/db/schema";
import {
  createAudience,
  createContact,
  deleteContact,
  deleteUnsubscribedContacts,
  getActiveAudienceContacts,
  importContacts,
  updateContact,
} from "../src/lib/audiences";
import {
  createContactImport,
  createTopLevelContact,
  deleteTopLevelContact,
  updateTopLevelContact,
} from "../src/lib/segments";
import {
  createSuppression,
  deleteSuppression,
  importSuppressions,
  updateSuppression,
} from "../src/lib/suppressions";
import { unsubscribe } from "../src/lib/unsubscribe";
import { createUnsubscribeToken } from "../src/lib/unsubscribe-core";
import { installD1TestDatabase, seedOrgUsers } from "./d1-test-helpers";

/**
 * Who may be mailed depends on three records that many actions change: a
 * person's copy in an audience, the organisation's own contact for them, and the
 * suppression list. These make up random histories of every such action, and
 * after each step compare whom a broadcast would reach with a plain model of the
 * documented rules. PAPERBOY_HISTORIES raises the number and
 * PAPERBOY_HISTORY_SEED changes them.
 */
setDefaultTimeout(300_000);
const HISTORIES = Number(process.env.PAPERBOY_HISTORIES ?? 150);
const SEED = Number(process.env.PAPERBOY_HISTORY_SEED ?? 20_261_228);
const PEOPLE = ["ada", "grace", "alan", "edsger"].map((name) => `${name}@example.net`);
const REASONS = ["manual", "unsubscribed", "bounced", "complained"] as const;
type Reason = (typeof REASONS)[number];
const STRENGTH: Record<Reason, number> = { bounced: 2, complained: 3, manual: 0, unsubscribed: 1 };

function generator(seed: number) {
  let state = seed >>> 0;
  const below = (limit: number) => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return Math.floor((((t ^ (t >>> 14)) >>> 0) / 4_294_967_296) * limit);
  };
  return { below, pick: <T>(choices: readonly T[]): T => choices[below(choices.length)]! };
}

/** What the rules say, in the plainest form that says it. */
type Model = {
  /** By audience and address: whether that copy is unsubscribed. */
  copies: Map<string, boolean>[];
  own: Map<string, boolean>;
  suppressed: Map<string, Reason>;
};

const ACTIONS = [
  "add to audience", "add to audience", "import to audience", "import to audience",
  "change address in audience", "delete from audience", "clean up audience",
  "add contact", "import contacts", "import contacts", "opt out by address", "opt in by address",
  "opt out one copy", "delete contact", "use a link", "suppress", "change suppression",
  "lift suppression", "import suppressions",
] as const;

test("whatever happens to somebody, a broadcast reaches them only if it should", async () => {
  const key = randomBytes(32);
  const done = new Map<string, number>();
  const reached = { no: 0, yes: 0 };

  for (let run = 0; run < HISTORIES; run += 1) {
    const { below, pick } = generator(SEED + run * 7_919);
    const local = installD1TestDatabase();
    const actor = { actorUserId: crypto.randomUUID(), orgId: crypto.randomUUID() };
    await seedOrgUsers(local, {
      members: [{ orgId: actor.orgId, role: "admin", userId: actor.actorUserId }],
      orgs: [actor.orgId],
    });
    const audiences: string[] = [];
    for (const name of ["News", "Offers"]) {
      audiences.push((await createAudience({ ...actor, payload: { name } })).id);
    }
    const model: Model = { copies: [new Map(), new Map()], own: new Map(), suppressed: new Map() };
    const optedOutByLink = (email: string) => model.suppressed.get(email) === "unsubscribed";
    /** Everything a person has here is marked, as an opt-out by link or list does. */
    const markAll = (email: string) => {
      for (const records of [...model.copies, model.own]) {
        if (records.has(email)) records.set(email, true);
      }
    };
    const strengthen = (email: string, reason: Reason) => {
      const current = model.suppressed.get(email);
      if (!current || STRENGTH[reason] > STRENGTH[current]) model.suppressed.set(email, reason);
      if (reason === "unsubscribed") markAll(email);
    };
    const suppressionId = async (email: string) =>
      (await local.db.select().from(emailSuppressions)).find((row) => row.email === email)?.id;
    const recordId = async (email: string, audienceId: string | null) =>
      (await local.db.select().from(contacts)).find(
        (row) => row.email === email && row.audienceId === audienceId,
      )?.id;

    /** Links in mail sent so far. They go on working whatever becomes of the contact. */
    const links: { contactId: string; email: string }[] = [];
    const history: string[] = [];
    for (let step = 0; step < 40; step += 1) {
      const action = pick(ACTIONS);
      const email = pick(PEOPLE);
      const other = pick(PEOPLE);
      const place = below(audiences.length);
      const audienceId = audiences[place]!;
      const copies = model.copies[place]!;
      const named = `${action}: ${email}`;
      let happened = true;

      if (action === "add to audience") {
        if (copies.has(email)) happened = false;
        else {
          const { id } = await createContact({ ...actor, audienceId, payload: { email } });
          links.push({ contactId: id, email });
          copies.set(email, optedOutByLink(email));
        }
      } else if (action === "import to audience") {
        const people = [...new Set([email, other])];
        await importContacts({ ...actor, audienceId, csv: `email\n${people.join("\n")}\n` });
        for (const person of people) {
          copies.set(person, (copies.get(person) ?? false) || optedOutByLink(person));
        }
      } else if (action === "change address in audience") {
        if (!copies.has(email) || copies.has(other)) happened = false;
        else {
          const contactId = (await recordId(email, audienceId))!;
          await updateContact({ ...actor, audienceId, contactId, payload: { email: other } });
          // Whoever said no at the old address has said no.
          copies.set(other, copies.get(email)! || optedOutByLink(other));
          copies.delete(email);
        }
      } else if (action === "delete from audience") {
        const contactId = await recordId(email, audienceId);
        if (!contactId) happened = false;
        else {
          await deleteContact({ ...actor, audienceId, contactId });
          copies.delete(email);
        }
      } else if (action === "clean up audience") {
        await deleteUnsubscribedContacts({ ...actor, audienceId });
        for (const [person, unsubscribed] of copies) if (unsubscribed) copies.delete(person);
      } else if (action === "add contact") {
        if (model.own.has(email)) happened = false;
        else {
          const unsubscribed = below(3) === 0;
          await createTopLevelContact({ ...actor, payload: { email, unsubscribed } });
          model.own.set(email, unsubscribed || optedOutByLink(email));
        }
      } else if (action === "import contacts") {
        const no = below(2) === 0;
        const on_conflict = pick(["skip", "upsert"]);
        const csv = `email,unsubscribed\n${email.toUpperCase()},${no}\n`;
        await createContactImport({ ...actor, payload: { csv, on_conflict } });
        model.own.set(email, (model.own.get(email) ?? false) || no || optedOutByLink(email));
      } else if (action === "opt out by address" || action === "opt in by address") {
        const unsubscribed = action === "opt out by address";
        const known = model.own.has(email) ? [model.own] : model.copies.filter((all) => all.has(email));
        if (known.length === 0) happened = false;
        else {
          await updateTopLevelContact({ ...actor, contactId: email, payload: { unsubscribed } });
          for (const records of known) records.set(email, unsubscribed || optedOutByLink(email));
        }
      } else if (action === "opt out one copy") {
        const contactId = await recordId(email, audienceId);
        if (!contactId) happened = false;
        else {
          await updateTopLevelContact({ ...actor, contactId, payload: { unsubscribed: true } });
          copies.set(email, true);
        }
      } else if (action === "delete contact") {
        // By address, the organisation's own contact goes before any copy.
        if (!model.own.has(email)) happened = false;
        else {
          await deleteTopLevelContact({ ...actor, contactId: email });
          model.own.delete(email);
        }
      } else if (action === "use a link") {
        const link = links[below(links.length || 1)];
        if (!link) happened = false;
        else {
          const token = createUnsubscribeToken({ ...link, key, orgId: actor.orgId });
          const now = (await local.db.select().from(contacts)).find(({ id }) => id === link.contactId);
          await unsubscribe({ key, token });
          // Both the address that got the mail and the one the contact has now.
          for (const said of new Set([link.email, now?.email ?? link.email])) {
            strengthen(said, "unsubscribed");
          }
          history.push(`  link of ${link.email}, now ${now?.email ?? "gone"}`);
        }
      } else if (action === "suppress") {
        if (model.suppressed.has(email)) happened = false;
        else {
          const reason = pick(REASONS);
          await createSuppression({ ...actor, payload: { email, reason } });
          strengthen(email, reason);
        }
      } else if (action === "change suppression") {
        const id = await suppressionId(email);
        if (!id || (other !== email && model.suppressed.has(other))) happened = false;
        else {
          const reason = pick(REASONS);
          await updateSuppression({ ...actor, payload: { email: other, reason }, suppressionId: id });
          model.suppressed.delete(email);
          model.suppressed.set(other, reason);
          if (reason === "unsubscribed") markAll(other);
        }
      } else if (action === "lift suppression") {
        const id = await suppressionId(email);
        if (!id) happened = false;
        else {
          await deleteSuppression({ ...actor, suppressionId: id });
          model.suppressed.delete(email);
        }
      } else {
        const reason = pick(REASONS);
        await importSuppressions({ ...actor, csv: `email,reason\n${email},${reason}\n` });
        strengthen(email, reason);
      }

      if (!happened) continue;
      done.set(action, (done.get(action) ?? 0) + 1);
      history.push(`${named}${["change address in audience", "change suppression", "import to audience"].includes(action) ? ` / ${other}` : ""}${/audience|copy/.test(action) ? ` in ${place}` : ""}`);

      for (const [index, id] of audiences.entries()) {
        const list = await getActiveAudienceContacts({ audienceId: id, orgId: actor.orgId });
        const mailed = list.map((contact) => contact.email).sort();
        const should = [...model.copies[index]!]
          .filter(([person, no]) => !no && !model.own.get(person) && !model.suppressed.has(person))
          .map(([person]) => person)
          .sort();
        reached.yes += should.length;
        reached.no += model.copies[index]!.size - should.length;
        if (mailed.join() !== should.join()) {
          throw new Error(
            `history ${run}: audience ${index} would reach [${mailed}], not [${should}]\n${history.join("\n")}`,
          );
        }
      }
    }
    local.close();
  }

  // The comparison is only worth something if all of this truly happened.
  expect([...done.keys()].sort()).toEqual([...new Set(ACTIONS)].sort());
  expect(Math.min(...done.values(), reached.yes, reached.no)).toBeGreaterThan(20);
  if (process.env.PAPERBOY_HISTORIES) console.log(Object.fromEntries(done), reached);
});
