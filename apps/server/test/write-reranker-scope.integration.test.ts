import { afterAll, beforeAll, beforeEach, afterEach, expect, it, vi } from "vitest";
import { uuidv7 } from "uuidv7";
import { DEFAULT_FEATURE_FLAGS } from "@mnemic/shared/flags";
import { readFeatureFlags, updateFeatureFlags } from "../src/flags/repository.js";
import { processCandidate } from "../src/gate/pipeline.js";
import * as gate from "../src/gate/gate.js";
import { retryPendingGroup } from "../src/gate/lifecycle.js";
import { createPending } from "../src/gate/pending-repository.js";
import { ingestCandidate } from "../src/ingest/ingest.js";
import { attachAuthority } from "../src/extraction/authority.js";
import { runExtractionWriteback } from "../src/chat/writeback.js";
import { createMemoryTaskHandlers } from "../src/tasks/memory-handlers.js";
import { claimTasks } from "../src/tasks/repository.js";
import { enqueueExtraction } from "../src/tasks/extraction-outbox.js";
import { createProvider } from "../src/providers/repository.js";
import { setupTestDb, type TestDb } from "./db-helper.js";
import { TEST_MASTER_KEY } from "./test-keys.js";
import { candidate, durableModels } from "./fixtures/durable-models.js";
let t: TestDb;
let models: ReturnType<typeof durableModels>;
beforeAll(async () => {
  t = await setupTestDb({ isolated: true });
  await createProvider(t.db, TEST_MASTER_KEY, {
    name: "write-flags",
    protocol: "openai-compatible",
    baseUrl: "https://example.invalid",
    apiKey: "offline",
    models: { chat: "chat", extraction: "extract", embedding: "embed" },
  });
}, 180000);
beforeEach(async () => {
  vi.spyOn(globalThis, "fetch").mockRejectedValue(Error("unexpected network"));
  vi.stubEnv("MNEMIC_READ_REINFORCE", undefined);
  models = durableModels();
  await t.sql`update feature_flags set flags=${JSON.stringify({ ...DEFAULT_FEATURE_FLAGS, reranker: true })}::jsonb,revision=0 where scope='server'`;
});
afterEach(async () => {
  expect(globalThis.fetch).not.toHaveBeenCalled();
  expect(await t.sql`select id from model_usage where slot='reranker'`).toHaveLength(0);
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});
afterAll(async () => {
  await t?.close();
});
async function configure(over: Partial<typeof DEFAULT_FEATURE_FLAGS>) {
  const now = await readFeatureFlags(t.db);
  return (
    await updateFeatureFlags(t.db, {
      expected_revision: now.revision,
      flags: { ...now.flags, ...over },
    })
  ).snapshot;
}
async function seed() {
  const p = uuidv7(),
    c = uuidv7(),
    m = uuidv7();
  await t.sql`insert into projects(id,name) values(${p},'write flags')`;
  await t.sql`insert into conversations(id,project_id) values(${c},${p})`;
  await t.sql`insert into messages(id,conversation_id,speaker,raw_text,msg_time) values(${m},${c},'user','database decision',now())`;
  return { p, c, m };
}
async function message(f: Awaited<ReturnType<typeof seed>>) {
  const id = uuidv7();
  await t.sql`insert into messages(id,conversation_id,speaker,raw_text,msg_time) values(${id},${f.c},'user','new evidence',now())`;
  return id;
}
const fact = (over: Record<string, unknown> = {}) =>
  attachAuthority(candidate(over) as Parameters<typeof attachAuthority>[0]);
it.each([false, true])("Gate off redacts and audits secrets with decay=%s", async (decay) => {
  const f = await seed();
  await configure({ memory_gate: false, decay });
  const evaluate = vi.spyOn(gate, "evaluateGate");
  const priorAudits =
    await t.sql`select id from audit_log where action='redact' and target='candidate.value'`;
  const secret = "ghp_" + "A".repeat(36);
  const r = await processCandidate(
    t.db,
    f.p,
    fact({ value: secret, entities: [secret], confidence: 0.1 }),
    f.m,
  );
  expect(r.decision).toBe("WRITE");
  expect(r.scores).toBeNull();
  expect(evaluate).not.toHaveBeenCalled();
  if (r.decision === "WRITE") {
    expect(r.candidate.value).toContain("[REDACTED]");
    expect(r.candidate.entities).toEqual(["[REDACTED]"]);
    await ingestCandidate(t.db, f.p, r.candidate, f.m);
    expect(
      JSON.stringify(await t.sql`select value,entities from observations where evidence_id=${f.m}`),
    ).not.toContain(secret);
  }
  expect(await t.sql`select * from pending_candidates where evidence_id=${f.m}`).toHaveLength(0);
  const rows =
    await t.sql`select * from audit_log where action='redact' and target='candidate.value'`;
  const fresh = rows.filter((row) => !priorAudits.some((old) => old.id === row.id));
  expect(fresh).toHaveLength(1);
  expect(fresh[0]!.meta.count).toBe(1);
  expect(JSON.stringify(rows)).not.toContain(secret);
});
it("Gate enabled still rejects low confidence", async () => {
  const f = await seed();
  expect((await processCandidate(t.db, f.p, fact({ confidence: 0.1 }), f.m)).decision).toBe("SKIP");
});
it.each([false, true])(
  "pending retry honors Gate off without rescoring with decay=%s",
  async (decay) => {
    const f = await seed();
    await createPending(t.db, {
      projectId: f.p,
      candidate: fact({ confidence: 0.1 }),
      gateScores: {
        importance: 0.9,
        novelty: 1,
        futureUtility: 1,
        specificity: 1,
        confidence: 0.1,
      },
      evidenceId: f.m,
      ttlMs: 10000,
    });
    await configure({ memory_gate: false, decay });
    const score = vi.spyOn(gate, "evaluateGate");
    const promoted = await retryPendingGroup(t.db, f.p, "queue-project", "database");
    expect(promoted).toHaveLength(1);
    expect(promoted[0]!.status).toBe("promoted");
    expect(score).not.toHaveBeenCalled();
  },
);
it.each(["legacy", "durable"] as const)(
  "%s extraction freezes flags before the SDK call through Gate and Resolver",
  async (mode) => {
    const f = await seed();
    await ingestCandidate(
      t.db,
      f.p,
      fact({ source_type: "USER_CORRECTION", value: "original", valid_time: "2026-10-01" }),
      f.m,
    );
    const old = await configure({
      memory_gate: false,
      authority_resolution: false,
      read_time_resolution: true,
    });
    models.output([
      candidate({
        source_type: "AGENT_INFERENCE",
        assertion_intent: "UPDATE",
        value: "MySQL",
        confidence: 0.1,
      }),
    ]);
    const normal = models.generate.getMockImplementation()!;
    models.generate.mockImplementationOnce(async () => {
      await configure({ memory_gate: true, authority_resolution: true });
      return normal();
    });
    const id = await message(f);
    await extract(mode, f, id);
    expect(models.generate).toHaveBeenCalledTimes(1);
    const observations = await t.sql`select * from observations where evidence_id=${id}`;
    expect(observations).toHaveLength(1);
    const [trace] =
      await t.sql`select flags_snapshot,relation from resolution_traces where observation_id=${observations[0]!.id}`;
    expect(trace!.relation).toBe("supersede");
    expect(trace!.flags_snapshot).toEqual(old);
    expect((await readFeatureFlags(t.db)).revision).toBe(old.revision + 1);
  },
);

async function extract(
  mode: "legacy" | "durable",
  f: Awaited<ReturnType<typeof seed>>,
  id: string,
) {
  if (mode === "legacy")
    await runExtractionWriteback(
      t.db,
      TEST_MASTER_KEY,
      { projectId: f.p, text: "new decision", evidenceId: id },
      { factory: models.factory },
    );
  else {
    await enqueueExtraction(t.db, f.p, id);
    const [task] = await claimTasks(t.db, { projectId: f.p, types: ["EXTRACT"], leaseMs: 10000 });
    await createMemoryTaskHandlers(t.db, TEST_MASTER_KEY, { factory: models.factory }).EXTRACT(
      task!,
      { signal: new AbortController().signal, checkpoint: () => {} },
    );
  }
}
it.each(["legacy", "durable"] as const)(
  "%s confirms fresh evidence with decay enabled and retains the pre-model snapshot",
  async (mode) => {
    const f = await seed();
    const first = await ingestCandidate(t.db, f.p, fact({ confidence: 0.6, importance: 0.8 }), f.m);
    const snapshot = await configure({ decay: true, read_time_resolution: true });
    const id = await message(f);
    const normal = models.generate.getMockImplementation()!;
    models.generate.mockImplementationOnce(async () => {
      await configure({ decay: false });
      return normal();
    });
    await extract(mode, f, id);
    expect(models.generate).toHaveBeenCalledTimes(1);
    expect((await readFeatureFlags(t.db)).flags.decay).toBe(false);
    expect(
      await t.sql`select r.relation,r.flags_snapshot,b.evidence_count,
      b.salience::float8 as salience,b.confidence::float8 as confidence,
      b.last_confirmed_at=o.recorded_at as confirmed
      from observations o join resolution_traces r on r.observation_id=o.id
      join beliefs b on b.id=r.belief_id
      where o.evidence_id=${id} and b.id=${first.beliefId}`,
    ).toEqual([
      {
        relation: "strengthen",
        flags_snapshot: snapshot,
        evidence_count: 2,
        salience: 0.8,
        confidence: 0.7,
        confirmed: true,
      },
    ]);
    if (mode === "durable")
      expect(
        await t.sql`select status from memory_tasks where project_id=${f.p} and type='EXTRACT'`,
      ).toEqual([{ status: "done" }]);
    expect(await t.sql`select id from retrieval_traces where project_id=${f.p}`).toHaveLength(0);
  },
);
