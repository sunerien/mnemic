import { readFileSync } from "node:fs";
import { afterAll, beforeAll, expect, it } from "vitest";
import { uuidv7 } from "uuidv7";
import { DEFAULT_FEATURE_FLAGS } from "@mnemic/shared/flags";
import { hardDeleteBelief } from "../src/beliefs/hard-delete.js";
import { attachAuthority } from "../src/extraction/authority.js";
import { ingestCandidate } from "../src/ingest/ingest.js";
import { retrieve } from "../src/retrieval/search.js";
import { readReadTimeReplay } from "../src/retrieval/read-time-history.js";
import { setupTestDb, type TestDb } from "./db-helper.js";
import { TEST_MASTER_KEY } from "./test-keys.js";

let t: TestDb;
beforeAll(async () => {
  t = await setupTestDb({ isolated: true });
}, 180000);
afterAll(async () => {
  await t?.close();
});

const oldValue = "cobalt private source";
const newValue = "cobalt private replacement";
const flagsSnapshot = {
  schema_version: 1 as const,
  revision: 0,
  flags: { ...DEFAULT_FEATURE_FLAGS, retrieval_vector: false },
};
async function seed(profile = true, projectId = uuidv7(), subject = "demo") {
  const conversation = uuidv7();
  await t.sql`insert into projects(id,name) values(${projectId},'delete fixture') on conflict do nothing`;
  await t.sql`insert into conversations(id,project_id) values(${conversation},${projectId})`;
  async function add(value: string, intent: "UPDATE" | "ASSERT", time: string) {
    const evidence = uuidv7();
    await t.sql`insert into messages(id,conversation_id,speaker,raw_text,msg_time) values(${evidence},${conversation},'user',${value},now())`;
    return ingestCandidate(
      t.db,
      projectId,
      attachAuthority({
        subject,
        attribute: "engine",
        value,
        type: "decision",
        valid_time: time,
        time_precision: "DAY",
        time_confidence: 1,
        assertion_intent: intent,
        source_type: "USER_EXPLICIT",
        importance: 0.8,
        confidence: 0.7,
        entities: [],
        is_profile: profile,
      }),
      evidence,
    );
  }
  const first = await add(oldValue, "ASSERT", "2025-01-01");
  const ignored = await add("different", "ASSERT", "2025-01-02");
  const updated = await add(newValue, "UPDATE", "2025-01-03");
  const beliefId = first.beliefId!;
  await t.sql`update beliefs set profile_dirty=false where id=${beliefId}`;
  const versions =
    await t.sql`select id from belief_versions where belief_id=${beliefId} order by id`;
  expect(versions).toHaveLength(2);
  const vector = JSON.stringify(Array(1024).fill(0.25));
  await t.sql`insert into memory_embeddings(id,belief_version_id,embedding,model)
 select gen_random_uuid(),v.id,${vector}::vector,'offline' from belief_versions v cross join generate_series(1,2) where v.belief_id=${beliefId}`;
  return {
    projectId,
    beliefId,
    versionIds: versions.map((v) => String(v.id)),
    observationIds: [first, ignored, updated].map((r) => r.observationId!),
    input: { projectId, beliefId, confirm: true },
  };
}
type Fixture = Awaited<ReturnType<typeof seed>>;
async function state(f: Fixture) {
  const b = f.beliefId;
  const [row] = await t.sql`select
    (select to_jsonb(b) from beliefs b where id=${b}) as belief,
    (select jsonb_agg(to_jsonb(v) order by id) from belief_versions v where belief_id=${b}) as versions,
    (select jsonb_agg(to_jsonb(r) order by id) from resolution_traces r where belief_id=${b}) as traces,
    (select jsonb_agg(to_jsonb(m) order by id) from memory_embeddings m where belief_version_id in ${t.sql(f.versionIds)}) as vectors,
    (select jsonb_agg(observation_id order by observation_id) from retired_observations where belief_id=${b}) as retired,
    (select jsonb_agg(version_id order by version_id) from retired_belief_versions where belief_id=${b}) as anchors,
    (select to_jsonb(d) from belief_deletions d where belief_id=${b}) as deletion,
    (select jsonb_agg(to_jsonb(a) order by id) from audit_log a where target=${b}) as audit`;
  return row!;
}

it.each([true, false])(
  "clears every version, vector and resolution and retains only deletion metadata (profile=%s)",
  async (profile) => {
    const f = await seed(profile);
    const same = await seed(false, f.projectId, "other");
    const foreign = await seed();
    const untouched = await Promise.all([state(same), state(foreign)]);
    const before = await state(f);
    expect(before.vectors).toHaveLength(4);
    expect(before.traces).toHaveLength(2);
    const search = () => retrieve(t.db, TEST_MASTER_KEY, f.projectId, "cobalt", { flagsSnapshot });
    const initial = await search();
    expect(initial.candidates.map((c) => c.beliefId)).toContain(f.beliefId);
    expect(await hardDeleteBelief(t.db, f.input)).toBe("deleted");
    expect((await search()).candidates.map((c) => c.beliefId)).toEqual([same.beliefId]);
    expect(await Promise.all([state(same), state(foreign)])).toEqual(untouched);
    const result = await state(f);
    expect(result).toMatchObject({
      belief: null,
      versions: null,
      vectors: null,
      traces: null,
      retired: [...f.observationIds].sort(),
      anchors: f.versionIds,
      deletion: { belief_id: f.beliefId, project_id: f.projectId, profile_dirty: profile },
      audit: [
        {
          actor: "server",
          action: "belief.hard_delete",
          decision: "deleted",
          target: f.beliefId,
          meta: { project_id: f.projectId, version: 1 },
        },
      ],
    });
    expect(result.audit).toHaveLength(1);
    const traces = await t.sql`select * from retrieval_traces where project_id=${f.projectId}`;
    expect(traces).toHaveLength(2);
    expect(JSON.stringify([result, traces])).not.toContain("private");
    const retained =
      await t.sql`select o.value,m.raw_text from observations o join messages m on m.id=o.evidence_id where o.id in ${t.sql(f.observationIds)}`;
    expect(retained).toHaveLength(3);
    expect(retained).toContainEqual({ value: oldValue, raw_text: oldValue });
  },
);

it("isolates successive generations, including observations that never produced versions", async () => {
  const old = await seed();
  await t.sql`update beliefs set status='deleted' where id=${old.beliefId}`;
  expect(await hardDeleteBelief(t.db, old.input)).toBe("deleted");
  const fresh = await seed(false, old.projectId);
  const replay = await readReadTimeReplay(t.db, {
    projectId: fresh.projectId,
    beliefId: fresh.beliefId,
    beliefVersionId: fresh.versionIds[1],
    authorityEnabled: true,
  });
  expect(replay?.decisions.map((d) => d.observationId).sort()).toEqual(
    [...fresh.observationIds].sort(),
  );
  expect(await hardDeleteBelief(t.db, fresh.input)).toBe("deleted");
  for (const f of [old, fresh])
    expect((await state(f)).retired).toEqual([...f.observationIds].sort());
});

it("requires literal confirmation, strips no unknown options and conceals other projects", async () => {
  const f = await seed();
  const before = await state(f);
  for (const input of [
    { ...f.input, confirm: false },
    { ...f.input, confirm: "true" },
    { ...f.input, extra: true },
    { ...f.input, beliefId: "bad" },
  ]) {
    await expect(hardDeleteBelief(t.db, input)).rejects.toThrow("INVALID_HARD_DELETE");
  }
  expect(await hardDeleteBelief(t.db, { ...f.input, projectId: uuidv7() })).toBe("not_found");
  expect(await hardDeleteBelief(t.db, { ...f.input, beliefId: uuidv7() })).toBe("not_found");
  expect(await state(f)).toEqual(before);
});

it("captures the scope synchronously and records one winner across concurrent deletions", async () => {
  const f = await seed();
  const other = await seed();
  const before = await state(other);
  const input = { ...f.input };
  const calls = Array.from({ length: 5 }, () => hardDeleteBelief(t.db, input));
  Object.assign(input, other.input);
  expect((await Promise.all(calls)).sort()).toEqual(["deleted", ...Array(4).fill("not_found")]);
  expect((await state(f)).audit).toHaveLength(1);
  expect(await state(other)).toEqual(before);
});

it.each(["vector", "audit"])(
  "rolls back the entire graph on a real %s write failure",
  async (failure) => {
    const f = await seed();
    const before = await state(f);
    const table = failure === "vector" ? "memory_embeddings" : "audit_log";
    const op = failure === "vector" ? "delete" : "insert";
    await t.sql`create function fail_purge_fixture() returns trigger language plpgsql as $$ begin
   raise exception 'forced purge failure'; end $$`;
    try {
      await t.sql.unsafe(
        `create trigger reject_purge before ${op} on ${table} for each row execute function fail_purge_fixture()`,
      );
      await expect(hardDeleteBelief(t.db, f.input)).rejects.toThrow("forced purge failure");
      expect(await state(f)).toEqual(before);
    } finally {
      await t.sql`drop function fail_purge_fixture() cascade`;
    }
  },
);

it("preserves deletion receipts across migration replay and cannot store value columns", async () => {
  const f = await seed();
  expect(await hardDeleteBelief(t.db, f.input)).toBe("deleted");
  const before = await state(f);
  expect(before.anchors).toEqual(f.versionIds);
  const ddl = readFileSync(
    new URL("../drizzle/0022_belief_deletions.sql", import.meta.url),
    "utf8",
  );
  for (const statement of ddl.split("--> statement-breakpoint")) await t.sql.unsafe(statement);
  expect(await state(f)).toEqual(before);
  const columns =
    await t.sql`select table_name,column_name from information_schema.columns where table_schema='public'
    and table_name in ('belief_deletions','retired_belief_versions') order by table_name,column_name`;
  expect(columns.map((c) => c.table_name + "." + c.column_name)).toEqual([
    "belief_deletions.belief_id",
    "belief_deletions.deleted_at",
    "belief_deletions.profile_dirty",
    "belief_deletions.project_id",
    "retired_belief_versions.belief_id",
    "retired_belief_versions.version_id",
  ]);
});

it("fails closed if a trace owned by a different project references the target", async () => {
  const f = await seed();
  const other = await seed();
  await t.sql`update resolution_traces set project_id=${other.projectId} where belief_id=${f.beliefId}`;
  const before = await state(f);
  await expect(hardDeleteBelief(t.db, f.input)).rejects.toMatchObject({ code: "23503" });
  expect(await state(f)).toEqual(before);
});

it("rolls back with an enclosing transaction", async () => {
  const f = await seed();
  const before = await state(f);
  await expect(
    t.db.transaction(async (tx) => {
      expect(await hardDeleteBelief(tx, f.input)).toBe("deleted");
      throw Error("cancel outer operation");
    }),
  ).rejects.toThrow("cancel outer operation");
  expect(await state(f)).toEqual(before);
});
