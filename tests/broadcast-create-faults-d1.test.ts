import { afterEach, beforeEach, expect, test } from "bun:test";
import { Database as SqliteDatabase } from "bun:sqlite";
import { createDatabase, setDatabase } from "../src/db/index";
import { applyLocalMigrations } from "../src/db/local";
import { createAudience, importContacts } from "../src/lib/audiences";
import { createBroadcast } from "../src/lib/broadcasts";
import { setJobQueueProducer } from "../src/lib/job-queue";
import { createTemplate, publishTemplate } from "../src/lib/templates";
import { seedMember, seedOrg, seedVerifiedDomain } from "./helpers/d1-seed";
import { type Fault, faultyBinding } from "./support/faulty-d1";

const environment = {
  PAPERBOY_PUBLIC_URL: "https://paperboy.example.com",
  PAPERBOY_UNSUBSCRIBE_SIGNING_KEY: Buffer.alloc(32, 7).toString("base64"),
};
const original = Object.keys(environment).map((name) => [name, process.env[name]] as const);
let sqlite: SqliteDatabase | undefined;
beforeEach(() => {
  Object.assign(process.env, environment);
});
afterEach(() => {
  setJobQueueProducer(null);
  sqlite?.close();
  sqlite = undefined;
  for (const [name, value] of original) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

async function createWith(faults: Fault[], idempotencyKey: string | null) {
  sqlite?.close();
  sqlite = new SqliteDatabase(":memory:", { strict: true });
  sqlite.exec("pragma foreign_keys = on");
  applyLocalMigrations(sqlite);
  const { d1, state } = faultyBinding(sqlite, faults);
  const db = createDatabase(d1 as never);
  setDatabase(db);
  setJobQueueProducer({ send: async () => {} });

  const orgId = await seedOrg(db);
  const actorUserId = await seedMember(db, [orgId], undefined, "owner");
  await seedVerifiedDomain(db, orgId, "news.example.com");
  const audience = await createAudience({ actorUserId, orgId, payload: { name: "Readers" } });
  await importContacts({
    actorUserId,
    audienceId: audience.id,
    csv: "email\na@example.net\nb@example.net",
    orgId,
  });
  const template = await createTemplate({
    actorUserId,
    orgId,
    payload: { name: "News", subject: "News", text: "News" },
  });
  await publishTemplate({ actorUserId, orgId, templateId: template.id });

  state.armed = true;
  const answer = await createBroadcast({
    idempotencyKey,
    payload: {
      audience_id: audience.id,
      from: "news@news.example.com",
      name: "News",
      template_id: template.id,
    },
    principal: { actorUserId, apiKeyId: null, environment: "live", orgId, scopes: null },
  }).then(
    ({ id, progress }) => ({ id, recipients: progress.total }),
    () => null,
  );
  state.armed = false;
  const stored = sqlite
    .query(
      `select id, (select count(*) from broadcast_recipients where broadcast_id = broadcasts.id) as recipients
       from broadcasts`,
    )
    .all();
  return { answer, calls: state.calls, stored };
}

// Somebody told that it failed sends it again, to everybody.
for (const idempotencyKey of [null, "news-1"]) {
  test(`creating a broadcast ${idempotencyKey ? "with" : "without"} a key only fails if there is none`, async () => {
    const clean = await createWith([], idempotencyKey);
    expect(clean.stored).toEqual([{ id: clean.answer!.id, recipients: 2 }]);
    let lostAnswers = 0;
    for (const when of ["before", "after"] as const) {
      for (let call = 1; call <= clean.calls; call += 1) {
        const { answer, stored } = await createWith([{ call, when }], idempotencyKey);
        expect(stored, `D1 call ${call} failed ${when} it ran`).toEqual(answer ? [answer] : []);
        if (answer) lostAnswers += 1;
      }
    }
    expect(lostAnswers).toBe(1);
  });
}
