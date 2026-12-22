import { readFileSync } from "node:fs";
import { eq } from "drizzle-orm";
import { uuidv7 } from "uuidv7";
import { afterAll, beforeAll, expect, it } from "vitest";
import { beliefs, observations } from "../src/db/schema.js";
import { attachAuthority } from "../src/extraction/authority.js";
import type { Candidate } from "../src/extraction/schema.js";
import { ingestCandidate, recordCandidate } from "../src/ingest/ingest.js";
import { resolveObservation } from "../src/resolver/resolver.js";
import { retrieve } from "../src/retrieval/search.js";
import { setupTestDb, type TestDb } from "./db-helper.js";
import { TEST_MASTER_KEY } from "./test-keys.js";

let t: TestDb;
const project = uuidv7();
const conversation = uuidv7();
beforeAll(async () => {
  t = await setupTestDb({ isolated: true });
  await t.sql`insert into projects(id,name) values(${project},'confirmation')`;
  await t.sql`insert into conversations(id,project_id) values(${conversation},${project})`;
}, 180000);
afterAll(async () => {
  await t?.close();
});

async function evidence() {
  const id = uuidv7();
  await t.sql`insert into messages(id,conversation_id,speaker,raw_text,msg_time)
    values(${id},${conversation},'user','offline','2000-01-01')`;
  return id;
}

function candidate(subject: string, patch: Partial<Candidate> = {}) {
  return attachAuthority({
    type: "decision",
    subject,
    attribute: "database",
    value: "Redis",
    valid_time: "2020-01-01",
    time_precision: "DAY",
    time_confidence: 1,
    assertion_intent: "ASSERT",
    source_type: "USER_EXPLICIT",
    importance: 0.7,
    confidence: 0.6,
    entities: [],
    is_profile: false,
    ...patch,
  });
}

async function seed() {
  const subject = uuidv7();
  const result = await ingestCandidate(t.db, project, candidate(subject), await evidence());
  expect(result.route).toBe("created");
  return { subject, id: result.beliefId! };
}

async function state(id: string) {
  const [row] = await t.sql`select current_version_id,evidence_count,confidence,salience,importance,
      to_char(last_confirmed_at at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as confirmed
    from beliefs where id=${id}`;
  return row!;
}

it("upgrades existing rows without inventing confirmation and replays without losing precision", async () => {
  const ddl = readFileSync(
    new URL("../drizzle/0020_salience_confirmation.sql", import.meta.url),
    "utf8",
  );
  await t.sql.begin(async (tx) => {
    await tx`create temporary table beliefs (id integer primary key, evidence_count int) on commit drop`;
    await tx`insert into beliefs values(1,42)`;
    await tx.unsafe(ddl);
    expect(await tx`select * from beliefs`).toEqual([
      { id: 1, evidence_count: 42, last_confirmed_at: null },
    ]);
    await tx`update beliefs set last_confirmed_at='2020-01-02 03:04:05.123456+00'`;
    await tx.unsafe(ddl);
    expect(
      await tx`select last_confirmed_at='2020-01-02 03:04:05.123456+00'::timestamptz as preserved from beliefs`,
    ).toEqual([{ preserved: true }]);
  });
});

it("uses the new Observation recording instant and keeps the stored salience baseline on duplicate delivery", async () => {
  const { subject, id } = await seed();
  const before = await state(id);
  expect(before.confirmed).toBeNull();
  const next = candidate(subject, { value: " redis ", valid_time: "1990-01-01", importance: 1 });
  const mid = await evidence();
  const result = await ingestCandidate(t.db, project, next, mid, {
    now: () => new Date("2099-01-01"),
  });
  expect(result.relation).toBe("strengthen");
  const after = await state(id);
  expect(after).toEqual({
    ...before,
    confidence: "0.700",
    evidence_count: 2,
    confirmed: expect.any(String),
  });
  expect(
    await t.sql`select b.last_confirmed_at=o.recorded_at as exact from beliefs b
    join observations o on o.id=${result.observationId} where b.id=${id}`,
  ).toEqual([{ exact: true }]);
  expect((await ingestCandidate(t.db, project, next, mid)).route).toBe("skipped");
  expect(await state(id)).toEqual(after);
});

it.each([
  ["extend", { value: "Redis cluster" }],
  ["supersede", { value: "MySQL", valid_time: "2021-01-01", assertion_intent: "UPDATE" }],
  ["weaken", { value: "MySQL", valid_time: "2019-01-01", assertion_intent: "UPDATE" }],
  ["weaken", { value: "MySQL", source_type: "AGENT_INFERENCE", assertion_intent: "UPDATE" }],
  ["ignore", { value: "MySQL" }],
  ["retract", { assertion_intent: "RETRACT" }],
] as const)("%s does not advance the confirmation clock %#", async (action, patch) => {
  const { subject, id } = await seed();
  await t.sql`update beliefs set last_confirmed_at='2010-01-01',created_at='2009-01-01' where id=${id}`;
  const before = await state(id);
  const result = await ingestCandidate(t.db, project, candidate(subject, patch), await evidence());
  expect(result.relation).toBe(action === "ignore" || action === "retract" ? null : action);
  const after = await state(id);
  expect(after.confirmed).toBe(before.confirmed);
  expect(after.salience).toBe(before.salience);
  if (result.relation) expect(after.evidence_count).toBe(2);
});

it("does not treat the current version's source as new corroboration", async () => {
  const { id } = await seed();
  await t.sql`update beliefs set created_at='2000-01-01' where id=${id}`;
  const [belief] = await t.db.select().from(beliefs).where(eq(beliefs.id, id));
  const [source] =
    await t.sql`select source_observation_id from belief_versions where id=${belief!.currentVersionId}`;
  const [observation] = await t.db
    .select()
    .from(observations)
    .where(eq(observations.id, source!.source_observation_id));
  // Even a direct Resolver call bypassing ingest deduplication cannot restart the decay interval.
  await resolveObservation(t.db, {
    projectId: project,
    observation: observation!,
    belief: belief!,
  });
  expect((await state(id)).confirmed).toBeNull();
});

it("does not confirm a replacement version when resolving an older snapshot", async () => {
  const { id, subject } = await seed();
  const pending = await recordCandidate(t.db, project, candidate(subject), await evidence(), {});
  if (pending.route !== "observed") throw Error("expected observation");
  const update = await ingestCandidate(
    t.db,
    project,
    candidate(subject, {
      value: "MySQL",
      valid_time: "2021-01-01",
      assertion_intent: "UPDATE",
    }),
    await evidence(),
  );
  expect(update.relation).toBe("supersede");
  const result = await resolveObservation(t.db, {
    projectId: project,
    belief: pending.belief,
    observation: pending.observation,
  });
  expect(result.relation).toBe("strengthen");
  expect((await state(id)).confirmed).toBeNull();
});

it("does not confirm against a current pointer belonging to another belief", async () => {
  const { id, subject } = await seed();
  const other = await seed();
  await t.sql`update beliefs set current_version_id=(select current_version_id from beliefs where id=${other.id}) where id=${id}`;
  await ingestCandidate(t.db, project, candidate(subject), await evidence());
  expect((await state(id)).confirmed).toBeNull();
});

it("ignores an incoming Evidence ID owned by a different project for confirmation", async () => {
  const { id, subject } = await seed();
  const other = uuidv7(),
    cid = uuidv7(),
    mid = uuidv7();
  await t.sql`insert into projects(id,name) values(${other},'other')`;
  await t.sql`insert into conversations(id,project_id) values(${cid},${other})`;
  await t.sql`insert into messages(id,conversation_id,speaker,raw_text,msg_time)
    values(${mid},${cid},'user','offline',now())`;
  await ingestCandidate(t.db, project, candidate(subject), mid);
  expect((await state(id)).confirmed).toBeNull();
});

it("does not confirm a soft-deleted belief on a matching assertion", async () => {
  const { id, subject } = await seed();
  await t.sql`update beliefs set status='deleted' where id=${id}`;
  await ingestCandidate(t.db, project, candidate(subject), await evidence());
  expect((await state(id)).confirmed).toBeNull();
});

it("preserves microseconds and never rewinds when older observations resolve last", async () => {
  const { id, subject } = await seed();
  await t.sql`update beliefs set created_at='2000-01-01' where id=${id}`;
  for (const [micros, expected] of [
    ["123455", "123455"],
    ["123456", "123456"],
    ["123450", "123456"],
  ] as const) {
    const [belief] = await t.db.select().from(beliefs).where(eq(beliefs.id, id));
    const observationId = uuidv7();
    await t.sql`insert into observations(id,project_id,type,subject,attribute,value,evidence_id,assertion_intent,source_type,authority,recorded_at)
      values(${observationId},${project},'decision',${subject},'database','"Redis"',${await evidence()},'ASSERT','USER_EXPLICIT',60,${"2020-01-01T00:00:00." + micros + "Z"}::timestamptz)`;
    const [observation] = await t.db
      .select()
      .from(observations)
      .where(eq(observations.id, observationId));
    const result = await resolveObservation(t.db, {
      projectId: project,
      observation: observation!,
      belief: belief!,
    });
    expect(result.relation).toBe("strengthen");
    expect((await state(id)).confirmed).toBe("2020-01-01T00:00:00." + expected + "Z");
  }
});

it("rolls back evidence, confidence and confirmation together when the surrounding write fails", async () => {
  const { id, subject } = await seed();
  const before = await state(id);
  const mid = await evidence();
  await expect(
    t.db.transaction(async (tx) => {
      await ingestCandidate(tx, project, candidate(subject), mid);
      const [inside] = await tx.select().from(beliefs).where(eq(beliefs.id, id));
      expect(inside!.lastConfirmedAt).toBeInstanceOf(Date);
      throw Error("ROLLBACK_CONFIRMATION");
    }),
  ).rejects.toThrow(/^ROLLBACK_CONFIRMATION$/);
  expect(await state(id)).toEqual(before);
  expect(await t.sql`select id from observations where evidence_id=${mid}`).toEqual([]);
});

it("real keyword hits leave every strength field and the confirmation clock untouched", async () => {
  const value = "needleconfirmation";
  const next = candidate(uuidv7(), { value });
  const { beliefId } = await ingestCandidate(t.db, project, next, await evidence());
  await ingestCandidate(t.db, project, next, await evidence());
  const before = await state(beliefId!);
  expect(before.confirmed).not.toBeNull();
  for (let i = 0; i < 3; i++) {
    const r = await retrieve(t.db, TEST_MASTER_KEY, project, value, { reinforce: false });
    expect(r.candidates.map((c) => c.beliefId)).toEqual([beliefId]);
    expect(await state(beliefId!)).toEqual(before);
  }
});
