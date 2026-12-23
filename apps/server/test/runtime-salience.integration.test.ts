import { durableModels } from "./fixtures/durable-models.js";
import { createProvider } from "../src/providers/repository.js";
import { afterAll, beforeAll, expect, it } from "vitest";
import { uuidv7 } from "uuidv7";
import { DEFAULT_FEATURE_FLAGS, createFeatureFlagSnapshot } from "@mnemic/shared/flags";
import { attachAuthority } from "../src/extraction/authority.js";
import type { Candidate } from "../src/extraction/schema.js";
import { ingestCandidate } from "../src/ingest/ingest.js";
import { retrieve, type RetrieveOptions } from "../src/retrieval/search.js";
import { setupTestDb, type TestDb } from "./db-helper.js";
import { TEST_MASTER_KEY } from "./test-keys.js";

let t: TestDb;
beforeAll(async () => {
  t = await setupTestDb({ isolated: true });
}, 180000);
afterAll(async () => {
  await t?.close();
});

const start = "2020-01-01T00:00:00.123456Z";
const week = "2020-01-08T00:00:00.123456Z";
const fusion = {
  mode: "weighted",
  weights: { keyword: 1, vector: 0, entity: 0, time: 0 },
  threshold: 0.1,
};
function snapshot(extra = {}) {
  return createFeatureFlagSnapshot({
    schema_version: 1,
    revision: 3,
    flags: { ...DEFAULT_FEATURE_FLAGS, retrieval_vector: false, decay: true, ...extra },
  });
}
function options(asOf = week) {
  return {
    fusion,
    flagsSnapshot: snapshot(),
    salienceDecay: {
      asOf,
      halfLifeDays: { decision: 28, preference: 14, progress: 7 },
      weight: 0.5,
    },
  };
}
async function setup() {
  const project = uuidv7(),
    conversation = uuidv7();
  await t.sql`insert into projects(id,name) values(${project},'decay')`;
  await t.sql`insert into conversations(id,project_id) values(${conversation},${project})`;
  async function write(
    type: Candidate["type"],
    importance: number,
    subject = uuidv7(),
    patch: Partial<Candidate> = {},
  ) {
    const evidence = uuidv7();
    await t.sql`insert into messages(id,conversation_id,speaker,raw_text,msg_time)
      values(${evidence},${conversation},'user','offline',now())`;
    const result = await ingestCandidate(
      t.db,
      project,
      attachAuthority({
        type,
        subject,
        attribute: "store",
        value: "needle",
        valid_time: "2019-01-01",
        time_precision: "DAY",
        time_confidence: 1,
        assertion_intent: "ASSERT",
        source_type: "USER_EXPLICIT",
        importance,
        confidence: 0.6,
        entities: [],
        is_profile: false,
        ...patch,
      }),
      evidence,
    );
    if (result.route === "created")
      await t.sql`update beliefs set created_at=${start} where id=${result.beliefId!}`;
    return { id: result.beliefId!, subject, result };
  }
  return {
    project,
    write,
    read: (opts: RetrieveOptions = options()) =>
      retrieve(t.db, TEST_MASTER_KEY, project, "needle", opts),
  };
}

async function trace(id: string) {
  return (
    await t.sql`select candidates,flags_snapshot,query_valid_at from retrieval_traces where id=${id}`
  )[0]!;
}

it("ranks by confirmation age before topK, leaves stored scores intact and restores rank on real corroboration", async () => {
  const { project, write, read } = await setup();
  const fast = await write("progress", 0.8),
    stable = await write("fact", 0.6);
  const rows = () => t.sql`select * from beliefs where project_id=${project} order by id`;
  const before = await rows();
  const fresh = await read({ ...options(start), topK: 1 });
  expect(fresh.candidates.map((c) => [c.beliefId, c.fusedScore])).toEqual([[fast.id, 0.9]]);
  for (let i = 0; i < 3; i++) {
    const later = await read({ ...options(), topK: 1 });
    expect(later.candidates.map((c) => [c.beliefId, c.fusedScore])).toEqual([[stable.id, 0.8]]);
    const row = await trace(later.traceId);
    expect(row.flags_snapshot).toEqual(snapshot());
    expect(row.query_valid_at).toBeNull();
    expect(row.candidates[1]).toMatchObject({
      selected: false,
      reason: "below_topk",
      fusedScore: 0.7,
      salienceDecay: {
        asOf: week,
        baseScore: 1,
        weight: 0.5,
        elapsedDays: 7,
        halfLifeDays: 7,
        projected: 0.4,
      },
      rankFusion: { components: [{ route: "keyword", contribution: 1 }] },
    });
    expect(row.candidates[0].salienceDecay).toMatchObject({ halfLifeDays: null, projected: 0.6 });
    for (const secret of ["needle", fast.subject, "confidence", "importance", "value"])
      expect(JSON.stringify(row.candidates)).not.toContain(secret);
  }
  expect(await rows()).toEqual(before);
  const { result } = await write("progress", 1, fast.subject);
  expect(result.relation).toBe("strengthen");
  const [confirmed] =
    await t.sql`select to_char(last_confirmed_at at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as instant,
      to_char((last_confirmed_at at time zone 'UTC') + interval '7 days','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as later,
      confidence,salience from beliefs where id=${fast.id}`;
  expect(confirmed).toMatchObject({ confidence: "0.700", salience: "0.800" });
  const restored = await read({ ...options(confirmed!.instant), topK: 1 });
  expect(restored.candidates.map((c) => [c.beliefId, c.fusedScore])).toEqual([[fast.id, 0.9]]);
  const again = await read({ ...options(confirmed!.later), topK: 1 });
  expect(again.candidates.map((c) => c.beliefId)).toEqual([stable.id]);
  expect((await trace(again.traceId)).candidates[1].salienceDecay).toMatchObject({
    elapsedDays: 7,
    projected: 0.4,
  });
});

it("a replacement labelled fact cannot reset the age or slow the initial progress curve", async () => {
  const { write, read } = await setup();
  const item = await write("progress", 0.8, uuidv7(), { value: "needle original" });
  const changed = await write("fact", 1, item.subject, {
    assertion_intent: "CORRECT",
    source_type: "USER_CORRECTION",
    valid_time: "2021-01-01",
    value: "needle replacement",
  });
  expect(changed.result.relation).toBe("supersede");
  const result = await read();
  expect(result.candidates.map((c) => c.value)).toEqual(["needle replacement"]);
  expect((await trace(result.traceId)).candidates[0].salienceDecay).toMatchObject({
    projected: 0.4,
    elapsedDays: 7,
    halfLifeDays: 7,
  });
});

it("uses projected strength for budget ordering and snapshots mutable inputs before awaiting", async () => {
  const { write, read } = await setup();
  await write("progress", 0.8);
  const b = await write("fact", 0.6);
  const opts = options();
  const result = read({
    ...opts,
    memoryBudget: { maxTokens: 1, countTokens: (s: string) => s.split("needle").length - 1 },
  });
  opts.salienceDecay.halfLifeDays.progress = 1;
  opts.salienceDecay.asOf = start;
  opts.salienceDecay.weight = 1;
  const answer = await result;
  expect(answer.candidates.map((c) => c.beliefId)).toEqual([b.id]);
  expect((await trace(answer.traceId)).candidates[1]).toMatchObject({
    reason: "token_budget",
    fusedScore: 0.7,
  });
});

it("applies decay to RRF before the abstention threshold and keeps trace metadata on refusal", async () => {
  const { write, read } = await setup();
  await write("preference", 0.8);
  const result = await read({
    ...options("2020-01-15T00:00:00.123456Z"),
    fusion: { mode: "rrf", k: 9, threshold: 0.08 },
  });
  expect(result).toMatchObject({ abstained: true, candidates: [] });
  const row = (await trace(result.traceId)).candidates[0];
  expect(row.fusedScore).toBeCloseTo(0.07, 12);
  expect(row.salienceDecay).toMatchObject({ baseScore: 0.1, halfLifeDays: 14, projected: 0.4 });
});

it("keeps microsecond age distinct from valid time, clamps negative age and respects expiry", async () => {
  const { write, read } = await setup();
  const item = await write("decision", 0.8);
  await t.sql`update belief_versions set valid_to='2060-01-01' where belief_id=${item.id}`;
  const ask = (asOf: string, validAt: string) =>
    read({ ...options(asOf), flagsSnapshot: snapshot({ retrieval_time: true }), validAt });
  const early = await ask("2018-01-01T00:00:00Z", week);
  expect(early.candidates[0]!.fusedScore).toBe(0.9);
  const result = await ask("2020-01-01T00:00:00.123457Z", week);
  const detail = (await trace(result.traceId)).candidates[0].salienceDecay;
  expect(detail.elapsedDays).toBeCloseTo(1 / 86400000000, 15);
  expect(detail.halfLifeDays).toBe(28);
  expect((await ask(start, "2060-01-01T00:00:00Z")).candidates).toEqual([]);
});

it("preserves null strength in metadata with no ranking credit from confidence or importance", async () => {
  const { write, read } = await setup();
  const a = await write("decision", 1);
  await t.sql`update beliefs set salience=null, confidence=1 where id=${a.id}`;
  const result = await read();
  expect(result.candidates[0]!.fusedScore).toBe(0.5);
  expect((await trace(result.traceId)).candidates[0].salienceDecay.projected).toBeNull();
});

it("requires the policy even for a trusted enabled snapshot", async () => {
  const { read, project } = await setup();
  await expect(read({ fusion, flagsSnapshot: snapshot() })).rejects.toThrow(
    "unsupported feature flag enabled",
  );
  expect(await t.sql`select id from retrieval_traces where project_id=${project}`).toHaveLength(0);
});

it("an installed policy with the flag off preserves the original fusion result and trace", async () => {
  const { write, read } = await setup();
  await write("progress", 0.8);
  const disabled = { fusion, flagsSnapshot: snapshot({ decay: false }) };
  const left = await read(disabled),
    right = await read({ ...options(), ...disabled });
  expect(left.candidates).toEqual(right.candidates);
  expect(right.candidates[0]!.fusedScore).toBe(1);
  expect(await trace(left.traceId)).toEqual(await trace(right.traceId));
});

it("rejects a cross-project root before writing a trace", async () => {
  const { write, read, project } = await setup();
  const item = await write("progress", 0.8, uuidv7(), { value: "needle original" });
  const foreign = await (await setup()).write("fact", 1, item.subject);
  await t.sql`update belief_versions set source_observation_id=${foreign.result.observationId!} where belief_id=${item.id}`;
  await expect(read()).rejects.toThrow(/^INVALID_SALIENCE_SOURCE$/);
  expect(await t.sql`select id from retrieval_traces where project_id=${project}`).toHaveLength(0);
});

it.each([
  { fusion: undefined },
  { flagsSnapshot: undefined },
  { flagsSnapshot: snapshot({ read_time_reinforcement: true }) },
  { salienceDecay: null },
  ...[
    { weight: 0 },
    { weight: 1.1 },
    { extra: "secret" },
    { halfLifeDays: { decision: 1, preference: 1, progress: 1 } },
    { asOf: "private" },
  ].map((patch) => ({ salienceDecay: { ...options().salienceDecay, ...patch } })),
])("rejects malformed or incompatible binding before any I/O %#", async (patch) => {
  let reads = 0;
  const db = new Proxy(t.db, {
    get() {
      reads++;
      throw Error("unexpected DB access");
    },
  });
  await expect(
    retrieve(db, TEST_MASTER_KEY, uuidv7(), "needle", Object.assign(options(), patch)),
  ).rejects.toThrow(/^INVALID_RUNTIME_SALIENCE_OPTIONS$/);
  expect(reads).toBe(0);
});

it("rejects an otherwise matching root Observation whose Evidence belongs to another project", async () => {
  const { write, read, project } = await setup();
  const item = await write("progress", 0.8);
  const other = await (await setup()).write("fact", 1, item.subject);
  await t.sql`update observations set evidence_id=(select evidence_id from observations where id=${other.result.observationId!})
    where id=${item.result.observationId!}`;
  await expect(read()).rejects.toThrow(/^INVALID_SALIENCE_SOURCE$/);
  expect(await t.sql`select id from retrieval_traces where project_id=${project}`).toHaveLength(0);
});

it("ignores a backdated late-evidence side branch when choosing the root", async () => {
  const { write, read } = await setup();
  const item = await write("progress", 0.8);
  const late = await write("fact", 1, item.subject, {
    value: "unrelated",
    assertion_intent: "UPDATE",
    valid_time: "2010-01-01",
  });
  expect(late.result.relation).toBe("weaken");
  const branch =
    await t.sql`update belief_versions set recorded_from='2018-01-01' where source_observation_id=${late.result.observationId!} returning id`;
  expect(branch).toHaveLength(1);
  const hit = await read();
  expect((await trace(hit.traceId)).candidates[0].salienceDecay.projected).toBe(0.4);
});

it("retains a representable small positive score after sixty half-lives at full weight", async () => {
  const { write, read } = await setup();
  await write("progress", 1);
  const asOf = new Date(Date.parse(start) + 420 * 86400000)
    .toISOString()
    .replace(".123Z", ".123456Z");
  const result = await read({
    ...options(asOf),
    fusion: { ...fusion, threshold: 0 },
    salienceDecay: { ...options(asOf).salienceDecay, weight: 1 },
  });
  expect(result.candidates[0]!.fusedScore).toBe(2 ** -60);
});

it("never rewards negative cosine scores for losing salience", async () => {
  const { write, read } = await setup();
  const item = await write("progress", 0.8);
  const providerName = uuidv7();
  const model = durableModels();
  await createProvider(t.db, TEST_MASTER_KEY, {
    name: providerName,
    protocol: "openai-compatible",
    baseUrl: "https://example.invalid",
    apiKey: "offline",
    models: { embedding: "embed" },
  });
  await t.sql`insert into memory_embeddings(id,belief_version_id,embedding,model)
    select ${uuidv7()}, current_version_id,${"[" + [-1, ...Array(1023).fill(0)].join(",") + "]"}::vector,'embed' from beliefs where id=${item.id}`;
  const result = await read({
    ...options(),
    providerName,
    factory: model.factory,
    flagsSnapshot: snapshot({ retrieval_vector: true, retrieval_keyword: false }),
    fusion: { ...fusion, weights: { keyword: 0, vector: 1, entity: 0, time: 0 } },
  });
  expect(result.abstained).toBe(true);
  expect((await trace(result.traceId)).candidates[0]).toMatchObject({
    vectorScore: -1,
    fusedScore: -1.3,
    salienceDecay: { baseScore: -1 },
  });
  expect(model.embedding).toHaveBeenCalledOnce();
});
