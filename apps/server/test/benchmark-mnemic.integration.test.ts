import { planMemoryAblation } from "../scripts/ablation-plan.js";
import { spawnSync } from "node:child_process";
import { withScore } from "./fixtures/score-provider.js";
import { randomUUID } from "node:crypto";
import { QWEN_RERANKER_MODEL } from "@mnemic/shared/management";
import { updateProviderRerankerConfig } from "../src/providers/reranker.js";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import type { Message } from "../scripts/benchmark-answer.js";
import type { MeasuredModel } from "../scripts/benchmark-usage.js";
import { planMemoryBenchmark } from "../scripts/benchmark-preflight.js";
import { prepareMemoryBaselineReview } from "../scripts/memory-baseline-review.js";
import {
  runBenchmarkMnemic,
  runMemoryBenchmarkSuite,
  runMeasuredMemoryBenchmarkSuite,
} from "../scripts/benchmark-mnemic.js";
import { buildMemoryBenchmark } from "../scripts/memory-benchmark.js";
import {
  compareMemoryBenchmarkAblation,
  compareMemoryBenchmarkMatrix,
} from "../scripts/memory-benchmark-ablation.js";
import {
  prepareMemoryBenchmarkReview,
  buildMemoryBenchmarkBundle,
  buildMemoryBenchmarkReport,
} from "../scripts/memory-benchmark-review.js";
import { readFeatureFlags } from "../src/flags/repository.js";
import * as reports from "../src/usage/read.js";
import { createProvider } from "../src/providers/repository.js";
import { setupTestDb, type TestDb } from "./db-helper.js";
import { candidate, durableModels } from "./fixtures/durable-models.js";
import { TEST_MASTER_KEY } from "./test-keys.js";

const providerName = "synthetic-offline";
const options = {
  inputTokenBudget: 25,
  generationModel: "offline-answer",
  embeddingModel: "offline-embedding",
  extractionModel: "offline-extraction",
  seed: 12,
};
const database = buildMemoryBenchmark().projects[0]!;
const ids = database.questions.map(({ id }) => id);
let t: TestDb;
beforeAll(async () => {
  t = await setupTestDb({ isolated: true });
  await createProvider(t.db, TEST_MASTER_KEY, {
    name: providerName,
    protocol: "openai-compatible",
    baseUrl: "https://example.invalid",
    apiKey: "offline",
    models: { extraction: options.extractionModel, embedding: options.embeddingModel },
  });
}, 180_000);
afterAll(async () => {
  await t?.close();
});

function setup() {
  const models = durableModels();
  models.output([]);
  const answerModel = {
    countInputTokens: vi.fn((_messages: readonly Message[]) => 25),
    answer: vi.fn((messages: readonly Message[]) => "Answer to " + messages[1]!.content),
  };
  const deps = {
    db: t.db,
    masterKey: TEST_MASTER_KEY,
    providerName,
    factory: models.factory,
    answerModel,
  };
  return { models, answerModel, deps };
}

function decisions() {
  const fixture = setup();
  const { models } = fixture;
  const generate = models.generate.getMockImplementation()!;
  const outputs = [
    [candidate({ valid_time: "2026-01-01" })],
    [],
    [candidate({ value: "SQLite", valid_time: "2026-02-01", assertion_intent: "CORRECT" })],
    [candidate({ value: "SQLite", valid_time: "2026-03-02", assertion_intent: "RETRACT" })],
  ];
  models.generate.mockImplementation(async () => {
    models.output(outputs.shift() ?? []);
    return generate();
  });
  return fixture;
}

it("queries the visible prefix once per probe and returns dataset order even across deletion", async () => {
  const { models, answerModel, deps } = decisions();
  const before = await readFeatureFlags(t.db);
  const request = {
    ...options,
    questionIds: [...ids].reverse(),
    mnemicFlagOverrides: { retrieval_time: true },
  };
  const running = runBenchmarkMnemic(request, deps);
  request.questionIds.length = 0;
  request.mnemicFlagOverrides.retrieval_time = false;
  const report = await running;
  expect(report).toMatchObject({
    ...options,
    method: "mnemic",
    schemaVersion: 1,
    datasetId: "mnemic-synthetic-v1",
    mnemicFlagsSnapshot: { flags: { retrieval_time: true, read_time_reinforcement: false } },
  });
  expect(await readFeatureFlags(t.db)).toEqual(before);
  expect(report.rows.map((row) => row.questionId)).toEqual(ids);
  expect(report.rows.map((row) => row.untilSessionId)).toEqual(
    database.questions.map((q) => q.untilSessionId),
  );
  expect(report.rows.map((row) => row.sourceEvidenceIds)).toEqual([
    ["database-decision-message"],
    ["database-correction-message"],
    [],
    [],
    ["database-correction-message"],
  ]);
  expect(report.rows.map((row) => row.retrievalAbstained)).toEqual([
    false,
    false,
    true,
    true,
    false,
  ]);
  expect(models.generate).toHaveBeenCalledTimes(4);
  expect(answerModel.answer).toHaveBeenCalledTimes(5);
  const prompts = answerModel.answer.mock.calls.map(([messages]) => messages);
  expect(prompts.map((messages) => messages[1]!.content)).toEqual(
    [0, 1, 2, 4, 3].map((i) => database.questions[i]!.text),
  );
  expect(prompts[0]![0]!.content).toContain("PostgreSQL");
  expect(prompts[0]![0]!.content).not.toContain("SQLite");
  expect(prompts[1]![0]!.content).toContain("SQLite");
  expect(prompts[2]![0]!.content).not.toMatch(/PostgreSQL|SQLite/);
  expect(prompts[3]![0]!.content).toContain("SQLite");
  expect(prompts[4]![0]!.content).not.toContain("SQLite");
  for (const [i, row] of report.rows.entries()) {
    expect(row).toMatchObject({
      status: "answered",
      inputTokens: 25,
      answer: "Answer to " + database.questions[i]!.text,
    });
    const [trace] =
      await t.sql`select project_id,query_text,query_valid_at,flags_snapshot,reinforce_enabled
      from retrieval_traces where id=${row.traceId}`;
    expect(trace).toMatchObject({
      project_id: row.projectId,
      query_text: database.questions[i]!.text,
      flags_snapshot: report.mnemicFlagsSnapshot,
      reinforce_enabled: false,
    });
    if (i < 3) expect(trace?.query_valid_at).toBe(database.questions[i]!.queryValidAt);
    else expect(trace?.query_valid_at).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  }
  const projectId = report.rows[0]!.projectId;
  const evidence =
    await t.sql`select m.raw_text from messages m join conversations c on m.conversation_id=c.id
    where c.project_id=${projectId} order by c.id`;
  expect(evidence.map((row) => row.raw_text)).toEqual(
    database.sessions.map((s) => s.messages[0].text),
  );
  expect(await t.sql`select status from beliefs where project_id=${projectId}`).toMatchObject([
    { status: "retracted" },
  ]);
});

it("keeps one indexed anchor and prompts from the surviving observation at each cutoff", async () => {
  const { deps, models, answerModel } = decisions();
  const stored = await readFeatureFlags(t.db);
  const input = { ...options, questionIds: ids, resolutionExperiment: "read" };
  const running = runBenchmarkMnemic(input, deps);
  input.resolutionExperiment = "write";
  const run = await running;
  expect(run).toMatchObject({
    resolutionProfile: "rrf-v1",
    mnemicFlagsSnapshot: { flags: { read_time_resolution: true, read_time_reinforcement: false } },
  });
  const { projectId } = run.rows[0]!;
  const observations = await t.sql`
    select id, assertion_intent from observations where project_id=${projectId} order by recorded_at,id`;
  expect(observations).toHaveLength(3);
  const [initial, correction, withdrawal] = observations;
  expect([
    initial?.assertion_intent,
    correction?.assertion_intent,
    withdrawal?.assertion_intent,
  ]).toEqual(["ASSERT", "CORRECT", "RETRACT"]);
  const anchor = run.rows[0]!.beliefVersionIds[0]!;
  expect(
    await t.sql`select v.id, v.source_observation_id, b.current_version_id, b.status,
     b.evidence_count, v.value::text from beliefs b join belief_versions v on v.belief_id=b.id
     where b.project_id=${projectId}`,
  ).toEqual([
    {
      id: anchor,
      source_observation_id: initial!.id,
      current_version_id: anchor,
      status: "active",
      evidence_count: 1,
      value: '"PostgreSQL"',
    },
  ]);
  expect(await t.sql`select id from resolution_traces where project_id=${projectId}`).toHaveLength(
    0,
  );
  expect(models.embedding).toHaveBeenCalledTimes(1 + ids.length);
  const prompts = answerModel.answer.mock.calls.map(([messages]) => messages[0]!.content);
  expect(prompts[0]).toContain("PostgreSQL");
  for (const prompt of prompts.slice(1, 4)) {
    expect(prompt).toContain("SQLite");
    expect(prompt).not.toContain("PostgreSQL");
  }
  expect(prompts[4]).not.toMatch(/SQLite|PostgreSQL/);
  for (const [i, row] of run.rows.entries()) {
    const selected = i === 0 ? initial : i === 3 ? undefined : correction;
    expect(row).toMatchObject({
      beliefVersionIds: [anchor],
      sourceEvidenceIds: ["database-decision-message"],
      retrievalAbstained: false,
      replay: selected
        ? [
            {
              anchorVersionId: anchor,
              observationId: selected.id,
              sourceEvidenceId:
                i === 0 ? "database-decision-message" : "database-correction-message",
            },
          ]
        : [],
    });
    const [trace] =
      await t.sql`select flags_snapshot,candidates from retrieval_traces where id=${row.traceId}`;
    expect(trace).toMatchObject({
      flags_snapshot: run.mnemicFlagsSnapshot,
      candidates: [
        {
          beliefVersionId: anchor,
          rankFusion: { mode: "rrf", k: 60 },
          readTimeResolution: {
            status: selected ? "selected" : "unselected",
            observationId: selected?.id ?? null,
          },
        },
      ],
    });
  }
  expect(await readFeatureFlags(t.db)).toEqual(stored);
});

it("runs the write-time control with the same fusion and a real replacement version", async () => {
  const { deps, models } = decisions();
  const run = await runBenchmarkMnemic(
    { ...options, questionIds: [ids[1]], resolutionExperiment: "write" },
    deps,
  );
  expect(run).toMatchObject({
    resolutionProfile: "rrf-v1",
    mnemicFlagsSnapshot: { flags: { read_time_resolution: false } },
  });
  const row = run.rows[0]!;
  expect(row).not.toHaveProperty("replay");
  expect(row.sourceEvidenceIds).toEqual(["database-correction-message"]);
  expect(models.embedding).toHaveBeenCalledTimes(3);
  expect(
    await t.sql`select id from resolution_traces where project_id=${row.projectId}`,
  ).toHaveLength(1);
  const [trace] = await t.sql`select candidates from retrieval_traces where id=${row.traceId}`;
  expect(trace?.candidates).toMatchObject([
    { rankFusion: { mode: "rrf", k: 60, threshold: 0.001 } },
  ]);
});

it("keeps Gate redaction and normalized evidence deduplication before deferred resolution", async () => {
  const { models, deps, answerModel } = setup();
  const secret = "sk-" + "x".repeat(36);
  models.output([candidate({ value: "PostgreSQL " + secret }), candidate({ value: "duplicate" })]);
  const run = await runBenchmarkMnemic(
    { ...options, questionIds: [ids[0]], resolutionExperiment: "read" },
    deps,
  );
  const observations =
    await t.sql`select value::text from observations where project_id=${run.rows[0]!.projectId}`;
  expect(observations).toHaveLength(2);
  expect(JSON.stringify(observations)).not.toMatch(/sk-xxx|duplicate/);
  expect(answerModel.answer.mock.calls[0]![0][0]!.content).not.toContain(secret);
  expect(models.embedding).toHaveBeenCalledTimes(2);
});

it.each([true, false])(
  "honors authority_resolution=%s during replay without replacing the anchor",
  async (enabled) => {
    const { models, deps, answerModel } = setup();
    const generate = models.generate.getMockImplementation()!;
    const outputs = [
      [candidate({ valid_time: "2026-01-01" })],
      [],
      [
        candidate({
          valid_time: "2026-02-01",
          value: "SQLite",
          source_type: "PROJECT_FILE",
          assertion_intent: "UPDATE",
        }),
      ],
    ];
    models.generate.mockImplementation(async () => {
      models.output(outputs.shift() ?? []);
      return generate();
    });
    const run = await runBenchmarkMnemic(
      {
        ...options,
        questionIds: [ids[1]],
        resolutionExperiment: "read",
        mnemicFlagOverrides: { authority_resolution: enabled },
      },
      deps,
    );
    expect(run.rows[0]!.replay).toMatchObject([
      { sourceEvidenceId: enabled ? "database-decision-message" : "database-correction-message" },
    ]);
    expect(answerModel.answer.mock.calls[0]![0][0]!.content).toContain(
      enabled ? "PostgreSQL" : "SQLite",
    );
  },
);

it("enforces the shared call ceiling before the read-time answer", async () => {
  const { deps, answerModel } = decisions();
  await expect(
    runBenchmarkMnemic(
      { ...options, questionIds: [ids[0]], resolutionExperiment: "read", maxModelCalls: 4 },
      deps,
    ),
  ).rejects.toThrow("BENCHMARK_MODEL_CALL_BUDGET_EXHAUSTED");
  expect(answerModel.answer).not.toHaveBeenCalled();
});

it("honors time ablation without fetching future sessions or writing flags", async () => {
  const { models, deps } = decisions();
  const report = await runBenchmarkMnemic(
    { ...options, questionIds: [ids[2]], mnemicFlagOverrides: { retrieval_time: false } },
    deps,
  );
  expect(models.generate).toHaveBeenCalledTimes(3);
  expect(report.rows).toMatchObject([
    { questionId: "database-historical", sourceEvidenceIds: ["database-correction-message"] },
  ]);
  const [trace] =
    await t.sql`select query_valid_at from retrieval_traces where id=${report.rows[0]!.traceId}`;
  expect(trace?.query_valid_at).toBeNull();
});

it("only reinforces the selected belief in the opted-in replay, even before answer overflow", async () => {
  const stored = await readFeatureFlags(t.db);
  for (const enabled of [false, true]) {
    const { deps, answerModel } = decisions();
    const overrides = { read_time_reinforcement: enabled };
    const pending = runBenchmarkMnemic(
      { ...options, inputTokenBudget: 24, questionIds: [ids[0]], mnemicFlagOverrides: overrides },
      deps,
    );
    overrides.read_time_reinforcement = !enabled;
    const { mnemicFlagsSnapshot, rows } = await pending;
    const row = rows[0]!;
    expect(row.status).toBe("context-overflow");
    expect(row.beliefVersionIds).toHaveLength(1);
    expect(answerModel.answer).not.toHaveBeenCalled();
    expect(mnemicFlagsSnapshot.flags.read_time_reinforcement).toBe(enabled);
    expect(
      await t.sql`select reinforce_enabled, flags_snapshot from retrieval_traces
      where id=${row.traceId} and project_id=${row.projectId}`,
    ).toEqual([{ reinforce_enabled: enabled, flags_snapshot: mnemicFlagsSnapshot }]);
    expect(
      await t.sql`select salience::float8, confidence::float8, importance::float8, evidence_count
      from beliefs where project_id=${row.projectId} and current_version_id=${row.beliefVersionIds[0]!}`,
    ).toEqual([
      { salience: enabled ? 0.95 : 0.9, confidence: 0.9, importance: 0.9, evidence_count: 1 },
    ]);
  }
  expect(await readFeatureFlags(t.db)).toEqual(stored);
});

it.each([
  { questionIds: ids.slice(0, 3), temporal: false, selected: 3, salience: 1 },
  { questionIds: [ids[2]], temporal: true, selected: 0, salience: 0.9 },
])(
  "caps repeated reinforcement and leaves abstentions untouched ($selected selections)",
  async ({ questionIds, temporal, selected, salience }) => {
    const { rows } = await runBenchmarkMnemic(
      {
        ...options,
        questionIds,
        mnemicFlagOverrides: { read_time_reinforcement: true, retrieval_time: temporal },
      },
      decisions().deps,
    );
    expect(rows.flatMap((row) => row.beliefVersionIds)).toHaveLength(selected);
    expect(
      await t.sql`select salience::float8 from beliefs where project_id=${rows[0]!.projectId}`,
    ).toEqual([{ salience }]);
  },
);

it("does not inherit reinforcement from the database or the environment", async () => {
  const before = await readFeatureFlags(t.db);
  vi.stubEnv("MNEMIC_READ_REINFORCE", "1");
  try {
    await t.sql`update feature_flags set flags=jsonb_set(flags,'{read_time_reinforcement}','true')`;
    const stored = await readFeatureFlags(t.db);
    expect(stored.flags.read_time_reinforcement).toBe(true);
    for (const extra of [{}, { mnemicFlagOverrides: { read_time_reinforcement: false } }]) {
      const run = await runMemoryBenchmarkSuite(
        { ...suiteOptions, questionIds: [ids[0]], ...extra },
        suiteFixture(decisions()).deps,
      );
      expect(run.mnemic.mnemicFlagsSnapshot.flags.read_time_reinforcement).toBe(false);
      expect(
        await t.sql`select salience::float8 from beliefs where project_id=${run.mnemic.rows[0]!.projectId}`,
      ).toEqual([{ salience: 0.9 }]);
    }
    expect(await readFeatureFlags(t.db)).toEqual(stored);
  } finally {
    vi.unstubAllEnvs();
    await t.sql`update feature_flags set flags=${JSON.stringify(before.flags)}::jsonb`;
  }
});

it("isolates projects and records overflow without consuming an answer call", async () => {
  const { models, answerModel, deps } = setup();
  const report = await runBenchmarkMnemic(
    {
      ...options,
      questionIds: ["package-manager-before-correction", ids[0]],
      inputTokenBudget: 24,
      maxModelCalls: 6,
    },
    deps,
  );
  expect(report.modelCallBudget).toEqual({ limit: 6, used: 6 });
  expect(models.generate).toHaveBeenCalledTimes(4);
  expect(models.embedding).toHaveBeenCalledTimes(2);
  expect(answerModel.answer).not.toHaveBeenCalled();
  expect(new Set(report.rows.map((row) => row.projectId)).size).toBe(2);
  for (const row of report.rows) {
    expect(row).toMatchObject({ status: "context-overflow", inputTokens: 25 });
    expect(row).not.toHaveProperty("answer");
  }
});

it("counts real write indexing, query embedding and the answer in one ceiling", async () => {
  const { models, deps } = decisions();
  const report = await runBenchmarkMnemic(
    { ...options, questionIds: [ids[0]], maxModelCalls: 5 },
    deps,
  );
  expect(models.embedding).toHaveBeenCalledTimes(2);
  expect(report.modelCallBudget).toEqual({ limit: 5, used: 5 });
  expect(report.rows[0]?.status).toBe("answered");
});

it.each([2, 3])(
  "stops when the budget runs out before query embedding or generation (%i)",
  async (limit) => {
    const { models, answerModel, deps } = setup();
    await expect(
      runBenchmarkMnemic({ ...options, questionIds: [ids[0]], maxModelCalls: limit }, deps),
    ).rejects.toThrow("BENCHMARK_MODEL_CALL_BUDGET_EXHAUSTED");
    expect(models.embedding).toHaveBeenCalledTimes(limit - 2);
    expect(answerModel.countInputTokens).toHaveBeenCalledTimes(limit - 2);
    expect(answerModel.answer).not.toHaveBeenCalled();
  },
);

it("rejects degraded extraction instead of scoring an empty retrieval", async () => {
  const { models, answerModel, deps } = setup();
  models.output("not a candidate list");
  await expect(runBenchmarkMnemic({ ...options, questionIds: [ids[0]] }, deps)).rejects.toThrow(
    "BENCHMARK_EXTRACTION_DEGRADED",
  );
  expect(models.generate).toHaveBeenCalledTimes(2);
  expect(answerModel.answer).not.toHaveBeenCalled();
});

it.each([
  { questionIds: ["unknown"] },
  { questionIds: [ids[0], ids[0]] },
  { questionIds: [] },
  { generationModel: " " },
  { seed: 1.5 },
  { resolutionExperiment: "on" },
  { mnemicFlagOverrides: { decay: true } },
  {
    resolutionExperiment: "write",
    mnemicFlagOverrides: { decay: true, read_time_reinforcement: true },
  },
  { resolutionExperiment: "read", mnemicFlagOverrides: { read_time_reinforcement: true } },
  { resolutionExperiment: "write", mnemicFlagOverrides: { read_time_reinforcement: true } },
  { maxModelCalls: 0 },
  { mnemicFlagOverrides: { read_time_reinforcement: "true" } },
  { mnemicFlagOverrides: { read_time_resolution: true } },
  { validAt: "2026-02-02T00:00:00.000Z" },
])("rejects invalid options before replay (%j)", async (invalid) => {
  const { deps, models, answerModel } = setup();
  const before = await t.sql`select id from projects order by id`;
  await expect(
    runBenchmarkMnemic({ ...options, questionIds: [ids[0]], ...invalid }, deps),
  ).rejects.toThrow();
  expect(await t.sql`select id from projects order by id`).toEqual(before);
  expect(models.generate).not.toHaveBeenCalled();
  expect(answerModel.answer).not.toHaveBeenCalled();
});

const suiteOptions = {
  ...options,
  windowSessionCount: 1,
  topK: 1,
  candidateLimit: 1,
  mem0ExtractionModel: "offline-mem0-extraction",
  mem0ClassificationModel: "offline-mem0-classification",
};

function suiteFixture(fixture = setup()) {
  const { answerModel, ...replay } = fixture.deps;
  answerModel.answer.mockImplementation((messages) => messages.at(-1)!.content);
  const model = {
    ...answerModel,
    embed: vi.fn(() => [1, 0]),
    extract: vi.fn(() => ["a fact"]),
    classify: vi.fn(() => ({ operation: "ADD" })),
  };
  return { deps: { ...replay, model }, models: fixture.models, model };
}

it("pairs real replay sources with five reviewable baselines under one frozen selection", async () => {
  const { deps, model } = suiteFixture(decisions());
  const request = {
    ...suiteOptions,
    questionIds: [ids[1], ids[0]],
    mnemicFlagOverrides: { retrieval_time: true },
  };
  const running = runMemoryBenchmarkSuite(request, deps);
  request.questionIds.length = 0;
  request.seed++;
  request.topK++;
  request.mnemicFlagOverrides.retrieval_time = false;
  const result = await running;
  const { mnemic, suite } = result;
  expect(result).not.toHaveProperty("modelCallBudget");
  expect(mnemic).toMatchObject({
    ...options,
    mnemicFlagsSnapshot: { flags: { retrieval_time: true } },
    rows: [
      { questionId: ids[0], sourceEvidenceIds: ["database-decision-message"] },
      { questionId: ids[1], sourceEvidenceIds: ["database-correction-message"] },
    ],
  });
  const { extractionModel, ...baseline } = suiteOptions;
  expect(mnemic.extractionModel).toBe(extractionModel);
  expect(suite).toMatchObject({
    ...baseline,
    datasetId: mnemic.datasetId,
    questionIds: ids.slice(0, 2),
  });
  expect(prepareMemoryBaselineReview(suite).rows).toHaveLength(10);
  for (const question of database.questions.slice(0, 2)) {
    const rows = [...mnemic.rows, ...suite.rows].filter((row) => row.questionId === question.id);
    expect(rows).toHaveLength(6);
    for (const row of rows)
      expect(row).toMatchObject({ status: "answered", answer: question.text });
  }
  expect(model.answer).toHaveBeenCalledTimes(12);
});

it("skips only the overflowing prompt and counts actual invocations across all methods", async () => {
  const { deps, model } = suiteFixture();
  model.countInputTokens.mockImplementation((messages) => (messages.length > 3 ? 26 : 25));
  const result = await runMemoryBenchmarkSuite(
    { ...suiteOptions, questionIds: [ids[0]], maxModelCalls: 18 },
    deps,
  );
  expect(result.mnemic.rows[0]?.status).toBe("answered");
  expect(result.suite.fullContextOverflowQuestionIds).toEqual([ids[0]]);
  expect(model.countInputTokens).toHaveBeenCalledTimes(6);
  expect(model.answer).toHaveBeenCalledTimes(5);
  expect(result.modelCallBudget).toEqual({ limit: 18, used: 18 });
});

// After Mnemic's two extracts, query embedding and answer, every adapter shares the remainder.
it.each([
  // limit, answers, baseline embeddings, Mem0 extracts, classifications
  [4, 1, 0, 0, 0],
  [7, 4, 0, 0, 0],
  [11, 5, 3, 0, 0],
  [12, 5, 3, 1, 0],
  [13, 5, 4, 1, 0],
  [17, 5, 5, 2, 2],
  [18, 5, 6, 2, 2],
] as const)(
  "denies the next invocation at a shared limit of %i",
  async (limit, answers, embeddings, extracts, classifications) => {
    const { deps, models, model } = suiteFixture();
    await expect(
      runMemoryBenchmarkSuite(
        { ...suiteOptions, questionIds: [ids[0]], maxModelCalls: limit },
        deps,
      ),
    ).rejects.toThrow("BENCHMARK_MODEL_CALL_BUDGET_EXHAUSTED");
    expect(models.generate).toHaveBeenCalledTimes(2);
    expect(models.embedding).toHaveBeenCalledTimes(1);
    expect(model.answer).toHaveBeenCalledTimes(answers);
    expect(model.embed).toHaveBeenCalledTimes(embeddings);
    expect(model.extract).toHaveBeenCalledTimes(extracts);
    expect(model.classify).toHaveBeenCalledTimes(classifications);
  },
);

it.each([
  { candidateLimit: 0 },
  { mem0ClassificationModel: " " },
  { maxModelCalls: 1.5 },
  { questionIds: ["unknown"] },
  { questionIds: [ids[0], ids[0]] },
  { mnemicFlagOverrides: { read_time_reinforcement: 1 } },
  { mnemicFlagOverrides: { read_time_resolution: true } },
  { unknownOption: true },
])("validates all suite settings before writes or model calls (%j)", async (invalid) => {
  const { deps, model, models } = suiteFixture();
  const before = await t.sql`select id from projects order by id`;
  await expect(
    runMemoryBenchmarkSuite({ ...suiteOptions, questionIds: [ids[0]], ...invalid }, deps),
  ).rejects.toThrow();
  expect(await t.sql`select id from projects order by id`).toEqual(before);
  expect(models.generate).not.toHaveBeenCalled();
  expect(model.answer).not.toHaveBeenCalled();
  expect(model.embed).not.toHaveBeenCalled();
});

it("rejects a late adapter failure without returning a partial suite or retrying", async () => {
  const { deps, model } = suiteFixture();
  model.classify.mockImplementation(() => {
    throw Error("CLASSIFIER_UNAVAILABLE");
  });
  await expect(
    runMemoryBenchmarkSuite({ ...suiteOptions, questionIds: [ids[0]], maxModelCalls: 19 }, deps),
  ).rejects.toThrow("CLASSIFIER_UNAVAILABLE");
  expect(model.classify).toHaveBeenCalledTimes(1);
  expect(model.answer).toHaveBeenCalledTimes(5);
});

it("reaches the planned minimum with all prompts overflowing, no facts and native vector off", async () => {
  const { deps, model, models } = suiteFixture();
  model.countInputTokens.mockReturnValue(26);
  model.extract.mockReturnValue([]);
  const request = {
    ...suiteOptions,
    questionIds: [ids[4], ids[3]],
    mnemicFlagOverrides: { retrieval_vector: false },
    maxModelCalls: 14,
  };
  const plan = planMemoryBenchmark({ options: request });
  const result = await runMemoryBenchmarkSuite(request, deps);
  expect(result.modelCallBudget).toEqual({ limit: 14, used: 14 });
  expect(result.modelCallBudget?.used).toBe(plan.budget.minimum.calls);
  expect(models.generate).toHaveBeenCalledTimes(4);
  expect(models.embedding).not.toHaveBeenCalled();
  expect(model.extract).toHaveBeenCalledTimes(4);
  expect(model.embed).toHaveBeenCalledTimes(6);
  expect(model.answer).not.toHaveBeenCalled();
  expect(model.classify).not.toHaveBeenCalled();
});

it("runs all 100 probes through all six methods with no extra calls for token counting", async () => {
  const { deps, model, models } = suiteFixture();
  model.extract.mockReturnValue([]);
  const result = await runMemoryBenchmarkSuite({ ...suiteOptions, maxModelCalls: 1040 }, deps);
  const questions = buildMemoryBenchmark().projects.flatMap((project) =>
    project.questions.map((q) => q.id),
  );
  expect(result.mnemic.rows.map((row) => row.questionId)).toEqual(questions);
  expect(result.suite.questionIds).toEqual(questions);
  expect(prepareMemoryBaselineReview(result.suite).rows).toHaveLength(500);
  const draft = prepareMemoryBenchmarkReview(JSON.parse(JSON.stringify(result)));
  expect(draft.mnemic.rows).toHaveLength(100);
  expect(draft.mnemic.rows[3]).toMatchObject({
    referenceAnswer: null,
    retrievalAbstained: true,
    annotation: { expected: "abstain", observed: null },
  });
  expect(model.answer).toHaveBeenCalledTimes(600);
  expect(models.generate).toHaveBeenCalledTimes(80);
  expect(models.embedding).toHaveBeenCalledTimes(100);
  expect(model.embed).toHaveBeenCalledTimes(180);
  expect(model.extract).toHaveBeenCalledTimes(80);
  expect(model.classify).not.toHaveBeenCalled();
  expect(result.modelCallBudget).toEqual({ limit: 1040, used: 1040 });
  const plan = planMemoryBenchmark({ options: suiteOptions });
  expect(plan.budget.allFitNoFacts.calls).toBe(result.modelCallBudget?.used);
}, 60_000);

const measuredOptions = { ...suiteOptions, questionIds: [ids[0]], maxModelCalls: 20 };
const pricingJson = JSON.stringify({
  currency: "USD",
  rates: ["extraction", "embedding"].map((slot) => ({
    slot,
    provider_name: providerName,
    model_id: slot === "extraction" ? options.extractionModel : options.embeddingModel,
    effective_from: "2020-01-01T00:00:00Z",
    input_per_million: "1",
    output_per_million: "2",
  })),
});
const unknownUsage = { totalTokens: null, estimatedCost: null };
function usage(totalTokens: string | null, amount = "0.000000000001", currency = "USD") {
  return { totalTokens, estimatedCost: { currency, amount } };
}

function measuredFixture(fixture = setup()) {
  const { answerModel, ...replay } = fixture.deps;
  const model = {
    countInputTokens: answerModel.countInputTokens,
    answer: vi.fn(async (_messages: readonly Message[]) => ({
      value: "answer",
      usage: usage("9007199254740993"),
    })),
    embed: vi.fn(() => ({ value: [1, 0], usage: usage("2") })),
    extract: vi.fn(() => ({ value: ["a fact"], usage: usage("7") })),
    classify: vi.fn<MeasuredModel["classify"]>(() => ({
      value: { operation: "ADD" },
      usage: usage("11"),
    })),
  };
  return { deps: { ...replay, model, pricingJson }, model, models: fixture.models };
}

async function gradeScoreArm(
  measured: Awaited<ReturnType<typeof runMeasuredMemoryBenchmarkSuite>>,
) {
  const review = prepareMemoryBenchmarkReview(measured.run);
  const [row] = review.mnemic.rows;
  const writes = await t.sql`select id from observations where project_id=${row!.projectId}`;
  Object.assign(review.mnemic, {
    writes: writes.map(({ id }) => ({ id, label: "relevant" })),
  });
  for (const r of [...review.mnemic.rows, ...review.suite.rows])
    Object.assign(r.annotation!, { observed: "abstain", recalledFactIds: [] });
  for (const w of review.suite.mem0Writes) Object.assign(w, { label: "neutral" });
  return { ...measured, review };
}

const scoreOptions = {
  ...options,
  questionIds: [ids[0]],
  maxModelCalls: 20,
  resolutionExperiment: "write",
  mnemicFlagOverrides: { reranker: true },
};

it.each(["write", "read"])(
  "reranks %s anchors through a pinned Score provider and counts its receipt once",
  async (resolutionExperiment) => {
    await withScore(t, async (id, requests) => {
      const stored = await readFeatureFlags(t.db);
      async function arm(reranker: boolean) {
        const { deps, models } = measuredFixture();
        const generate = models.generate.getMockImplementation()!;
        const outputs = [[candidate()], [], [candidate({ subject: "other", value: "SQLite" })]];
        models.generate.mockImplementation(async () => {
          if (reranker && outputs.length === 3)
            await updateProviderRerankerConfig(t.db, id, { expected_revision: 0, config: null });
          models.output(outputs.shift() ?? []);
          return generate();
        });
        const prices = JSON.parse(pricingJson);
        prices.rates.push({
          ...prices.rates[0],
          slot: "reranker",
          provider_name: "qwen-score-api",
          model_id: QWEN_RERANKER_MODEL,
        });
        const sources = { ...deps, rerankerProviderId: id, pricingJson: JSON.stringify(prices) };
        const promise = runMeasuredMemoryBenchmarkSuite(
          {
            ...measuredOptions,
            resolutionExperiment,
            questionIds: [ids[1]],
            maxModelCalls: 100,
            mnemicFlagOverrides: { reranker },
          },
          sources,
        );
        sources.rerankerProviderId = randomUUID();
        const measured = await promise;
        return gradeScoreArm(measured);
      }
      const control = await arm(false);
      expect(requests).toHaveLength(0);
      const variant = await arm(true);
      expect(requests).toHaveLength(1);
      expect(requests[0]).toHaveLength(2);
      expect(variant.sdkCoverage).toBe("complete");
      const [row] = variant.run.mnemic.rows;
      expect(row!.sourceEvidenceIds).toEqual([
        "database-correction-message",
        "database-decision-message",
      ]);
      expect(control.run.mnemic.rows[0]!.sourceEvidenceIds).toEqual(
        [...row!.sourceEvidenceIds].reverse(),
      );
      const [trace] =
        await t.sql`select candidates,flags_snapshot from retrieval_traces where id=${row!.traceId}`;
      expect(trace!.flags_snapshot.flags.reranker).toBe(true);
      expect(trace!.candidates[0].reranker).toMatchObject({ status: "applied", rank: 1 });
      const summary = {
        rerankerProfile: { model: QWEN_RERANKER_MODEL, providerId: id, revision: 0 },
        rerankCalls: 1,
      };
      expect(buildMemoryBenchmarkReport(variant)).toMatchObject(summary);
      const comparison = compareMemoryBenchmarkAblation({ control, variant });
      expect(comparison).toMatchObject({
        flag: "reranker",
        variant: summary,
        usageDelta: {
          totalTokens: "13",
          estimatedCost: { currency: "USD", amount: "0.000017000000" },
        },
      });
      expect(comparison.variant.callsUsed).toBe(comparison.control.callsUsed! + 1);
      expect(JSON.stringify(variant)).not.toMatch(/offline-score-private|127\.0\.0\.1/);
      expect(await readFeatureFlags(t.db)).toEqual(stored);
    });
  },
);

it.each(["wrong model", "wrong status", "replaced slot"])(
  "clears native totals for a Score receipt with %s",
  async (fault) => {
    await withScore(t, async (id, requests) => {
      const { deps, model } = measuredFixture(decisions());
      model.answer.mockImplementationOnce(async () => {
        const [receipt] =
          await t.sql`select id from model_usage where slot='reranker' order by id desc limit 1`;
        if (fault === "wrong model")
          await t.sql`update model_usage set model_id='other' where id=${receipt!.id}`;
        else if (fault === "wrong status")
          await t.sql`update model_usage set status='error' where id=${receipt!.id}`;
        else
          await t.sql`update model_usage set slot='embedding',purpose='embedding_query',model_id=${options.embeddingModel},provider_name=${providerName} where id=${receipt!.id}`;
        return { value: "answer", usage: usage("1") };
      });
      const result = await runMeasuredMemoryBenchmarkSuite(
        { ...measuredOptions, ...scoreOptions, maxModelCalls: 30 },
        { ...deps, rerankerProviderId: id },
      );
      expect(result.sdkCoverage).toBe("incomplete");
      expect(result.usage.mnemic).toEqual(unknownUsage);
      expect(result.mnemicUsageBreakdown?.memory).toBeNull();
      expect(requests).toHaveLength(1);
    });
  },
);

it("requires a trusted binding and a finite budget before creating a project", async () => {
  const { deps, models } = decisions();
  const count = () => t.sql`select count(*) from projects`;
  const before = await count();
  await expect(runBenchmarkMnemic(scoreOptions, deps)).rejects.toThrow(
    "INVALID_BENCHMARK_RERANKER",
  );
  const bound = { ...deps, rerankerProviderId: randomUUID() };
  await expect(
    runBenchmarkMnemic({ ...scoreOptions, maxModelCalls: undefined }, bound),
  ).rejects.toThrow("INVALID_BENCHMARK_RERANKER");
  await expect(runBenchmarkMnemic(scoreOptions, bound)).rejects.toThrow(
    "RERANKER_PROVIDER_NOT_FOUND",
  );
  expect(await count()).toEqual(before);
  expect(models.generate).not.toHaveBeenCalled();
});

it("spends no Score budget for empty pools and rejects a disabled binding", async () => {
  await withScore(t, async (id, requests) => {
    const deps = { ...setup().deps, rerankerProviderId: id };
    const result = await runBenchmarkMnemic(scoreOptions, deps);
    expect(result.rows[0]!.retrievalAbstained).toBe(true);
    await updateProviderRerankerConfig(t.db, id, { expected_revision: 0, config: null });
    await expect(runBenchmarkMnemic(scoreOptions, deps)).rejects.toThrow(
      "RERANKER_PROVIDER_UNCONFIGURED",
    );
    expect(requests).toHaveLength(0);
  });
});

it("denies Score before network I/O when prior extractions and embeddings exhausted the cap", async () => {
  await withScore(t, async (id, requests) => {
    const { deps, answerModel } = decisions();
    await expect(
      runBenchmarkMnemic(
        { ...scoreOptions, maxModelCalls: 4 },
        { ...deps, rerankerProviderId: id },
      ),
    ).rejects.toThrow("BENCHMARK_MODEL_CALL_BUDGET_EXHAUSTED");
    expect(requests).toHaveLength(0);
    expect(answerModel.answer).not.toHaveBeenCalled();
  });
});

it("does not grade fallback rankings or retry a failed Score request", async () => {
  await withScore(
    t,
    async (id, requests) => {
      const { deps, answerModel } = decisions();
      await expect(
        runBenchmarkMnemic(scoreOptions, { ...deps, rerankerProviderId: id }),
      ).rejects.toThrow("BENCHMARK_RERANK_FAILED");
      expect(requests).toHaveLength(1);
      expect(answerModel.answer).not.toHaveBeenCalled();
    },
    true,
  );
});

it("accounts for indexing, retrieval, writes and answers in the six-method review bundle", async () => {
  const { deps } = measuredFixture(decisions());
  const {
    run,
    usage: totals,
    pricingRevision,
    sdkCoverage,
    mnemicUsageBreakdown,
  } = await runMeasuredMemoryBenchmarkSuite(measuredOptions, deps);
  expect(run.modelCallBudget).toEqual({ used: 20, limit: 20 });
  expect(mnemicUsageBreakdown).toEqual({
    answers: { calls: 1, ...usage("9007199254740993") },
    memory: { calls: 4, ...usage("36", "0.000046000000") },
  });
  expect(sdkCoverage).toBe("complete");
  expect(pricingRevision).toMatch(/^[0-9a-f]{64}$/);
  expect(totals).toEqual({
    // Two extractions + index and query embeddings + external answer.
    mnemic: usage("9007199254741029", "0.000046000001"),
    "no-memory": usage("9007199254740993"),
    "sliding-window": usage("9007199254740993"),
    "full-context": usage("9007199254740993"),
    "vector-memory": usage("9007199254740999", "0.000000000004"),
    "mem0-style": usage("9007199254741035", "0.000000000008"),
  });
  const review = prepareMemoryBenchmarkReview(run);
  Object.assign(review.mnemic, { writes: [{ id: "1", label: "relevant" }] });
  for (const row of [...review.mnemic.rows, ...review.suite.rows]) {
    Object.assign(row.annotation!, { observed: "abstain", recalledFactIds: [] });
  }
  for (const write of review.suite.mem0Writes) Object.assign(write, { label: "neutral" });
  const bundle = buildMemoryBenchmarkBundle({ run, review, usage: totals });
  for (const [method, total] of Object.entries(totals)) {
    expect(bundle.runs.find((row) => row.method === method)).toMatchObject(total);
  }
});

it("reconciles shared prefixes, NOOP decisions, an empty Mem0 cutoff and a skipped answer", async () => {
  const { deps, model } = measuredFixture();
  model.countInputTokens.mockImplementation((messages) => (messages.length > 4 ? 26 : 25));
  model.extract
    .mockReturnValueOnce({ value: ["first", "duplicate"], usage: usage("7") })
    .mockReturnValueOnce({ value: [], usage: usage("7") });
  model.classify
    .mockReturnValueOnce({ value: { operation: "ADD" }, usage: usage("11") })
    .mockReturnValueOnce({ value: { operation: "NOOP" }, usage: usage("11") })
    .mockReturnValueOnce({
      value: { operation: "DELETE", targetId: "memory-1" },
      usage: usage("11"),
    });
  const measured = await runMeasuredMemoryBenchmarkSuite(
    { ...suiteOptions, questionIds: ids.slice(0, 2), maxModelCalls: 50 },
    deps,
  );
  const review = prepareMemoryBenchmarkReview(measured.run);
  Object.assign(review.mnemic, { writes: [] });
  for (const row of [...review.mnemic.rows, ...review.suite.rows]) {
    if (row.annotation) Object.assign(row.annotation, { observed: "abstain", recalledFactIds: [] });
  }
  for (const write of review.suite.mem0Writes) Object.assign(write, { label: "neutral" });
  expect(review.suite.mem0Writes).toHaveLength(2);
  expect(review.suite.fullContextOverflowQuestionIds).toEqual([ids[1]]);
  expect(model.answer).toHaveBeenCalledTimes(11);
  expect(model.extract).toHaveBeenCalledTimes(3);
  expect(model.classify).toHaveBeenCalledTimes(3);
  // Three cached sessions, two vector queries, three facts and one nonempty Mem0 query.
  expect(model.embed).toHaveBeenCalledTimes(9);
  const submission = { ...measured, review };
  expect(buildMemoryBenchmarkReport(submission)).toMatchObject({
    callsUsed: 31,
    mnemicUsageBreakdown: { answers: { calls: 2 }, memory: { calls: 5 } },
    scale: { regime: "mixed", tokens: null },
  });
  submission.mnemicUsageBreakdown!.memory!.calls--;
  expect(() => buildMemoryBenchmarkReport(submission)).toThrow("INCONSISTENT_BENCHMARK_METERING");
});

it.each(["write", "read"])(
  "separates the idle clock from dated questions in measured %s runs",
  async (resolutionExperiment) => {
    const stored = await readFeatureFlags(t.db);
    async function arm(enabled: boolean) {
      const { deps, models } = measuredFixture();
      const generate = models.generate.getMockImplementation()!;
      const outputs = [
        [candidate({ type: "progress", valid_time: "2026-01-01" })],
        [],
        [candidate({ type: "fact", subject: "stable-project", valid_time: "2026-02-01" })],
      ];
      models.generate.mockImplementation(async () => {
        models.output(outputs.shift() ?? []);
        return generate();
      });
      const overrides = { decay: enabled, retrieval_time: true, retrieval_keyword: false };
      const pending = runMeasuredMemoryBenchmarkSuite(
        {
          ...measuredOptions,
          questionIds: ids.slice(1, 3),
          resolutionExperiment,
          mnemicFlagOverrides: overrides,
          maxModelCalls: 100,
        },
        deps,
      );
      overrides.decay = !enabled;
      const measured = await pending;
      const { run } = measured;
      expect(run.mnemic.mnemicFlagsSnapshot.flags.decay).toBe(enabled);
      const [recent, historical] = run.mnemic.rows;
      const both = ["database-decision-message", "database-correction-message"];
      expect(recent!.sourceEvidenceIds).toEqual(enabled ? [...both].reverse() : both);
      expect(historical!.sourceEvidenceIds).toEqual([both[0]]);
      const clocks = new Set<string>();
      for (const [index, row] of run.mnemic.rows.entries()) {
        const [trace] =
          await t.sql`select query_valid_at, flags_snapshot, candidates from retrieval_traces
        where project_id=${row.projectId} and id=${row.traceId}`;
        expect(trace!.flags_snapshot).toEqual(run.mnemic.mnemicFlagsSnapshot);
        expect(trace!.query_valid_at).toEqual(database.questions[index + 1]!.queryValidAt);
        for (const item of trace!.candidates) {
          if (enabled) {
            expect(item.salienceDecay.elapsedDays).toBeCloseTo(30, 3);
            clocks.add(item.salienceDecay.asOf);
          } else expect(item).not.toHaveProperty("salienceDecay");
        }
      }
      expect(clocks.size).toBe(enabled ? 1 : 0);
      const review = prepareMemoryBenchmarkReview(run);
      const writes = await t.sql`select id from observations where project_id=${recent!.projectId}`;
      expect(writes).toHaveLength(2);
      Object.assign(review.mnemic, { writes: writes.map(({ id }) => ({ id, label: "relevant" })) });
      for (const row of [...review.mnemic.rows, ...review.suite.rows]) {
        Object.assign(row.annotation!, { observed: "abstain", recalledFactIds: [] });
      }
      for (const write of review.suite.mem0Writes) Object.assign(write, { label: "neutral" });
      return { ...measured, review };
    }
    const control = await arm(false);
    const variant = await arm(true);
    expect(buildMemoryBenchmarkReport(control)).not.toHaveProperty("decayProfile");
    expect(buildMemoryBenchmarkReport(variant)).toMatchObject({ decayProfile: "idle-30d-v1" });
    const comparison = compareMemoryBenchmarkAblation({ control, variant });
    expect(comparison).toMatchObject({
      flag: "decay",
      settings: { resolutionProfile: "rrf-v1" },
      variant: { decayProfile: "idle-30d-v1" },
      usageDelta: { totalTokens: "0" },
    });
    expect(comparison.control.callsUsed).toBeGreaterThan(0);
    expect(comparison.variant.callsUsed).toBe(comparison.control.callsUsed);
    expect(await readFeatureFlags(t.db)).toEqual(stored);
  },
);

it("compares measured reinforcement runs across a correction with no extra model calls", async () => {
  async function arm(enabled: boolean) {
    const { deps, model } = measuredFixture(decisions());
    model.answer.mockResolvedValue({ value: "Insufficient evidence", usage: usage("1") });
    const { run, usage: totals } = await runMeasuredMemoryBenchmarkSuite(
      {
        ...measuredOptions,
        questionIds: ids.slice(0, 3),
        maxModelCalls: 100,
        mnemicFlagOverrides: { retrieval_time: false, read_time_reinforcement: enabled },
      },
      deps,
    );
    const review = prepareMemoryBenchmarkReview(run);
    Object.assign(review.mnemic, {
      writes: [
        { id: "1", label: "relevant" },
        { id: "2", label: "relevant" },
      ],
    });
    for (const row of [...review.mnemic.rows, ...review.suite.rows]) {
      Object.assign(row.annotation!, { observed: "abstain", recalledFactIds: [] });
    }
    for (const write of review.suite.mem0Writes) Object.assign(write, { label: "neutral" });
    return { run, review, usage: totals };
  }
  const control = await arm(false);
  const variant = await arm(true);
  const report = compareMemoryBenchmarkAblation({ control, variant });
  const exposure = { questionsWithSelections: 3, versionSelections: 3, repeatVersionSelections: 1 };
  expect(report).toMatchObject({
    flag: "read_time_reinforcement",
    selectionExposure: { control: exposure, variant: exposure },
  });
  expect(report.control.callsUsed).toBeGreaterThan(0);
  expect(report.variant.callsUsed).toBe(report.control.callsUsed);
  expect(report.control.usage.totalTokens).not.toBeNull();
  expect(report.variant.usage).toEqual(report.control.usage);
});

it("compares metered write and read resolution on identical probes and grades delivered evidence", async () => {
  async function arm(resolutionExperiment: "read" | "write") {
    const { deps, model } = measuredFixture(decisions());
    model.answer.mockResolvedValue({ value: "Insufficient evidence", usage: usage("1") });
    const measured = await runMeasuredMemoryBenchmarkSuite(
      {
        ...measuredOptions,
        questionIds: [ids[0], ids[1], ids[3]],
        maxModelCalls: 100,
        resolutionExperiment,
      },
      deps,
    );
    const { run, sdkCoverage } = measured;
    expect(sdkCoverage).toBe("complete");
    const review = prepareMemoryBenchmarkReview(run);
    expect(review.mnemic.rows.map((row) => row.sourceMessages.map((m) => m.id))).toEqual([
      ["database-decision-message"],
      ["database-correction-message"],
      [],
    ]);
    const writes =
      await t.sql`select id from observations where project_id=${run.mnemic.rows[0]!.projectId}`;
    expect(writes).toHaveLength(3);
    Object.assign(review.mnemic, { writes: writes.map(({ id }) => ({ id, label: "relevant" })) });
    for (const row of [...review.mnemic.rows, ...review.suite.rows]) {
      Object.assign(row.annotation!, { observed: "abstain", recalledFactIds: [] });
    }
    for (const write of review.suite.mem0Writes) Object.assign(write, { label: "neutral" });
    return { ...measured, review };
  }
  const control = await arm("write");
  const variant = await arm("read");
  const report = compareMemoryBenchmarkAblation({ control, variant });
  expect(report).toMatchObject({
    flag: "read_time_resolution",
    settings: { resolutionProfile: "rrf-v1" },
    usageDelta: {
      totalTokens: "-3",
      estimatedCost: { currency: "USD", amount: "-0.000003000000" },
    },
    control: { flagsSnapshot: { flags: { read_time_resolution: false } } },
    variant: { flagsSnapshot: { flags: { read_time_resolution: true } } },
    metrics: { conflictResolutionAccuracy: { deltaPercentagePoints: 0 } },
  });
  expect(report.variant.callsUsed).toBe(report.control.callsUsed! - 1);
  expect(
    BigInt(report.control.usage.totalTokens!) - BigInt(report.variant.usage.totalTokens!),
  ).toBe(3n);
  expect(JSON.stringify(report)).not.toMatch(/PostgreSQL|SQLite|observationId|anchorVersionId/);
  Object.assign(variant.review.mnemic.rows[2]!.annotation!, {
    recalledFactIds: ["database-initial"],
  });
  expect(() => compareMemoryBenchmarkAblation({ control, variant })).toThrow(
    "INVALID_MNEMIC_GRADE",
  );
});

it("counts fresh projects once each, even with repeated probes and an extraction retry", async () => {
  const { deps, models, model } = measuredFixture();
  const generate = models.generate.getMockImplementation()!;
  models.generate.mockImplementationOnce(async () => ({
    ...(await generate()),
    content: [{ type: "text", text: "broken json" }],
  }));
  model.answer.mockResolvedValue({ value: "answer", usage: usage("0", "0.000000000000") });
  const {
    run,
    usage: totals,
    sdkCoverage,
    mnemicUsageBreakdown,
  } = await runMeasuredMemoryBenchmarkSuite(
    {
      ...measuredOptions,
      maxModelCalls: 100,
      questionIds: [ids[0], ids[1], "package-manager-before-correction"],
    },
    deps,
  );
  expect(new Set(run.mnemic.rows.map((row) => row.projectId)).size).toBe(2);
  expect(models.generate).toHaveBeenCalledTimes(6);
  expect(models.embedding).toHaveBeenCalledTimes(3);
  expect(sdkCoverage).toBe("complete");
  expect(totals.mnemic).toEqual(usage("99", "0.000129000000"));
  expect(mnemicUsageBreakdown).toEqual({
    answers: { calls: 3, ...usage("0", "0.000000000000") },
    memory: { calls: 9, ...usage("99", "0.000129000000") },
  });
  expect(totals["no-memory"]).toEqual(usage("0", "0.000000000000"));
});

it("preserves independent unknowns, mixed currencies and zero-call overflow", async () => {
  const { deps, model } = measuredFixture();
  const { pricingJson: _prices, ...unpriced } = deps;
  model.countInputTokens.mockImplementation((messages) => (messages.length > 3 ? 26 : 25));
  model.extract.mockReturnValueOnce({ value: ["a fact"], usage: usage(null) });
  model.embed.mockReturnValueOnce({ value: [1, 0], usage: usage("2", "0.000000000002", "EUR") });
  const {
    usage: totals,
    pricingRevision,
    mnemicUsageBreakdown,
  } = await runMeasuredMemoryBenchmarkSuite(measuredOptions, unpriced);
  expect(pricingRevision).toBeNull();
  expect(mnemicUsageBreakdown).toEqual({
    answers: { calls: 1, ...usage("9007199254740993") },
    memory: { calls: 3, totalTokens: "33", estimatedCost: null },
  });
  expect(totals.mnemic).toEqual({ totalTokens: "9007199254741026", estimatedCost: null });
  expect(totals["vector-memory"]).toEqual({ totalTokens: "9007199254740999", estimatedCost: null });
  expect(totals["mem0-style"]).toEqual(usage(null, "0.000000000008"));
  expect(totals["full-context"]).toEqual(unknownUsage);
  expect(totals["no-memory"]).toEqual(usage("9007199254740993"));
});

it("keeps memory costs when all prompts overflow before answer generation", async () => {
  const { deps, model } = measuredFixture();
  const result = await runMeasuredMemoryBenchmarkSuite(
    { ...measuredOptions, inputTokenBudget: 24 },
    deps,
  );
  expect(model.answer).not.toHaveBeenCalled();
  const memory = usage("33", "0.000043000000");
  expect(result.mnemicUsageBreakdown).toEqual({
    answers: { calls: 0, ...unknownUsage },
    memory: { calls: 3, ...memory },
  });
  expect(result.usage.mnemic).toEqual(memory);
});

it("keeps oversized receipts in the original totals without emitting unusable operands", async () => {
  const { deps, model } = measuredFixture();
  const tokens = "1" + "0".repeat(128);
  model.answer.mockResolvedValueOnce({ value: "answer", usage: usage(tokens) });
  const result = await runMeasuredMemoryBenchmarkSuite(measuredOptions, deps);
  expect(result.usage.mnemic?.totalTokens).toBe(String(BigInt(tokens) + 33n));
  expect(result).not.toHaveProperty("mnemicUsageBreakdown");
});

it("never substitutes partial telemetry or the wrong SDK model for the measured run", async () => {
  for (const failure of ["missing", "wrong-model"]) {
    const { deps, model } = measuredFixture();
    model.answer.mockImplementationOnce(async () => {
      // Isolated fixture, after native calls and before aggregation.
      const [row] = await t.sql`select id from model_usage order by id desc limit 1`;
      if (failure === "missing") await t.sql`delete from model_usage where id=${row!.id}`;
      else await t.sql`update model_usage set model_id='different' where id=${row!.id}`;
      return { value: "answer", usage: usage("1") };
    });
    const result = await runMeasuredMemoryBenchmarkSuite(measuredOptions, deps);
    expect(result.sdkCoverage).toBe("incomplete");
    expect(result.usage.mnemic).toEqual(unknownUsage);
    expect(result.usage["no-memory"]).toEqual(usage("9007199254740993"));
    expect(result.mnemicUsageBreakdown).toEqual({
      answers: { calls: 1, ...usage("1") },
      memory: null,
    });
    expect(model.answer).toHaveBeenCalledTimes(6);
  }
});

it("requires a limit and validates prices before creating a project or admitting calls", async () => {
  const { deps, models } = measuredFixture();
  const before = await t.sql`select id from projects order by id`;
  await expect(runMeasuredMemoryBenchmarkSuite(suiteOptions, deps)).rejects.toThrow();
  await expect(
    runMeasuredMemoryBenchmarkSuite(measuredOptions, { ...deps, pricingJson: "bad" }),
  ).rejects.toThrow("MNEMIC_USAGE_PRICES_JSON invalid");
  expect(await t.sql`select id from projects order by id`).toEqual(before);
  expect(models.generate).not.toHaveBeenCalled();
});

it("enforces the existing ceiling before the last measured answer", async () => {
  const { deps, model } = measuredFixture();
  await expect(
    runMeasuredMemoryBenchmarkSuite({ ...measuredOptions, maxModelCalls: 18 }, deps),
  ).rejects.toThrow("BENCHMARK_MODEL_CALL_BUDGET_EXHAUSTED");
  expect(model.answer).toHaveBeenCalledTimes(5);
});

it("keeps all answers when the report is unavailable and never repeats a call", async () => {
  const { deps, model, models } = measuredFixture();
  const report = vi.spyOn(reports, "readUsageReport").mockRejectedValueOnce(Error("PRIVATE"));
  try {
    const result = await runMeasuredMemoryBenchmarkSuite(measuredOptions, deps);
    expect(result.sdkCoverage).toBe("incomplete");
    expect(result.usage.mnemic).toEqual(unknownUsage);
    expect(result.run.suite.rows).toHaveLength(5);
    expect(result.run.mnemic.rows[0]?.answer).toBe("answer");
    expect(JSON.stringify(result)).not.toContain("PRIVATE");
    expect(report).toHaveBeenCalledTimes(1);
    expect(model.answer).toHaveBeenCalledTimes(6);
    expect(models.generate).toHaveBeenCalledTimes(2);
  } finally {
    report.mockRestore();
  }
});

it("reports a measured 100-question run with all five baselines and actual Mem0 write grades", async () => {
  const { deps, model } = measuredFixture();
  model.answer.mockResolvedValue({ value: "Insufficient evidence", usage: usage("1") });
  const measured = await runMeasuredMemoryBenchmarkSuite(
    { ...suiteOptions, maxModelCalls: 1300 },
    deps,
  );
  expect(measured.run.modelCallBudget).toEqual({ limit: 1300, used: 1300 });
  const plan = planMemoryBenchmark({ options: suiteOptions });
  expect(plan.budget.allFitOneAddPerSession.calls).toBe(measured.run.modelCallBudget?.used);
  expect(model.answer).toHaveBeenCalledTimes(600);
  expect(model.classify).toHaveBeenCalledTimes(80);
  const probe = database.questions[3]!;
  const history = database.sessions.flatMap((session) =>
    session.messages.map((message) => message.text),
  );
  const prompts = model.answer.mock.calls.filter(
    ([messages]) => messages.at(-1)?.content === probe.text,
  );
  expect(prompts.map(([messages]) => messages.slice(1, -1).map((m) => m.content))).toContainEqual(
    history,
  );

  const review = prepareMemoryBenchmarkReview(measured.run);
  Object.assign(review.mnemic, { writes: [] });
  for (const row of [...review.mnemic.rows, ...review.suite.rows]) {
    Object.assign(row.annotation!, { observed: "abstain", recalledFactIds: [] });
  }
  expect(review.suite.mem0Writes).toHaveLength(80);
  for (const write of review.suite.mem0Writes) Object.assign(write, { label: "noise" });
  const result = spawnSync(
    process.execPath,
    ["--import", "tsx", "scripts/report-memory-benchmark.ts"],
    {
      cwd: fileURLToPath(new URL("..", import.meta.url)),
      input: JSON.stringify({ ...measured, review }),
      encoding: "utf8",
    },
  );
  expect(result.status).toBe(0);
  expect(result.stderr).toBe("");
  const report = JSON.parse(result.stdout);
  expect(report.settings.questionIds).toHaveLength(100);
  expect(report.callsUsed).toBe(1300);
  const csv = spawnSync(
    process.execPath,
    ["--import", "tsx", "scripts/report-memory-benchmark.ts", "--csv"],
    {
      cwd: fileURLToPath(new URL("..", import.meta.url)),
      input: JSON.stringify({ ...measured, review }),
      encoding: "utf8",
    },
  );
  expect(csv.status).toBe(0);
  expect(csv.stderr).toBe("");
  const [header, ...records] = csv.stdout
    .trimEnd()
    .split("\r\n")
    .map((line) => line.slice(1, -1).split('","'));
  expect(records).toHaveLength(6);
  for (const [index, record] of records.entries()) {
    const row = report.comparison.rows[index];
    expect(record[0]).toBe(row.method);
    expect(record[header!.indexOf("fit_questions")]).toBe("100");
    expect(record[header!.indexOf("fit_abstention_accuracy")]).toBe("0.4");
    expect(record[header!.indexOf("total_tokens")]).toBe(row.totalTokens);
    expect(record[header!.indexOf("estimated_cost")]).toBe(row.estimatedCost.amount);
    expect(record[header!.indexOf("currency")]).toBe(row.estimatedCost.currency);
  }
  expect(records[5]![header!.indexOf("noise_rate_denominator")]).toBe("80");
  expect(report.mnemicUsageBreakdown).toEqual({
    answers: { calls: 100, ...usage("100", "0.000000000100") },
    memory: { calls: 180, ...usage("1500", "0.001900000000") },
  });
  expect(report.metering).toEqual({
    sdkCoverage: "complete",
    pricingRevision: measured.pricingRevision,
  });
  expect(report.comparison.rows).toHaveLength(6);
  expect(report.comparison.temporalPairs).toHaveLength(6);
  for (const row of report.comparison.temporalPairs) {
    expect(row.bothCorrectRate).toEqual({ numerator: 0, denominator: 20, value: 0 });
    expect(row.bothGoldRecalledRate).toEqual({ numerator: 0, denominator: 20, value: 0 });
    expect(row.neitherCorrectIds).toHaveLength(20);
  }
  expect(report.comparison.correctionPairs).toHaveLength(6);
  for (const row of report.comparison.correctionPairs) {
    expect(row.bothCorrectRate).toEqual({ numerator: 0, denominator: 20, value: 0 });
    expect(row.neitherCorrectIds).toHaveLength(20);
    expect(row.staleExposureRate).toEqual({ numerator: 0, denominator: 20, value: 0 });
  }
  for (const [method, totals] of Object.entries(measured.usage)) {
    expect(report.comparison.rows).toContainEqual(
      expect.objectContaining({
        method,
        ...totals,
        metrics: expect.objectContaining({
          abstentionAccuracy: { numerator: 40, denominator: 100, value: 0.4 },
        }),
      }),
    );
  }
  expect(report.comparison.rows[5]).toMatchObject({
    method: "mem0-style",
    metrics: { noiseRate: { numerator: 80, denominator: 80, value: 1 } },
  });
  expect(report.scale).toMatchObject({
    regime: "fits",
    status: "fail",
    quality: { status: "insufficient-data" },
    tokens: {
      status: "fail",
      mnemicTotalTokens: "1600",
      fullContextTotalTokens: "100",
      excessTokens: "1550",
      stageDiagnostics: {
        answerExcessTokens: "50",
        memoryAllowanceTokens: "0",
        memoryExcessTokens: "1500",
        unusedTokens: "0",
      },
    },
  });
  expect(result.stdout).not.toMatch(
    /Insufficient evidence|a fact|projectId|traceId|sourceEvidenceIds|PostgreSQL/,
  );
}, 60000);

it("counts calls across all 100 probes, including cached vector writes only once", async () => {
  const { deps, model } = measuredFixture();
  model.extract.mockReturnValue({ value: [], usage: usage("7") });
  model.answer.mockResolvedValue({ value: "answer", usage: usage("1", "1.999999999999") });
  const {
    run,
    usage: totals,
    sdkCoverage,
  } = await runMeasuredMemoryBenchmarkSuite({ ...suiteOptions, maxModelCalls: 1040 }, deps);
  expect(run.modelCallBudget).toEqual({ used: 1040, limit: 1040 });
  expect(sdkCoverage).toBe("complete");
  expect(totals.mnemic).toEqual(usage("1600", "200.001899999900"));
  expect(totals["vector-memory"]).toEqual(usage("460", "200.000000000080"));
  expect(totals["mem0-style"]).toEqual(usage("660", "199.999999999980"));
  expect(totals["full-context"]).toEqual(usage("100", "199.999999999900"));
}, 60_000);

it("compares measured 100-question replays in a pair and a matrix without baseline costs", async () => {
  async function submission(overrides: {
    retrieval_vector?: boolean;
    retrieval_keyword?: boolean;
    decay?: boolean;
  }) {
    const { deps, model } = measuredFixture();
    model.extract.mockReturnValue({ value: [], usage: usage("7") });
    model.answer.mockResolvedValue({ value: "Insufficient evidence", usage: usage("1") });
    const measured = await runMeasuredMemoryBenchmarkSuite(
      {
        ...suiteOptions,
        ...(overrides.decay === undefined ? {} : { resolutionExperiment: "write" }),
        mnemicFlagOverrides: { retrieval_vector: true, retrieval_keyword: true, ...overrides },
        maxModelCalls: 1040,
      },
      deps,
    );
    const review = prepareMemoryBenchmarkReview(measured.run);
    Object.assign(review.mnemic, { writes: [] });
    for (const row of [...review.mnemic.rows, ...review.suite.rows]) {
      Object.assign(row.annotation!, { observed: "abstain", recalledFactIds: [] });
    }
    return { ...measured, review };
  }
  const control = await submission({});
  const variant = await submission({ retrieval_vector: false });
  const result = spawnSync(
    process.execPath,
    ["--import", "tsx", "scripts/compare-memory-benchmark-ablation.ts"],
    {
      cwd: fileURLToPath(new URL("..", import.meta.url)),
      input: JSON.stringify({ control, variant }),
      encoding: "utf8",
    },
  );
  expect(result.status).toBe(0);
  const report = JSON.parse(result.stdout);
  expect(report.settings.questionIds).toHaveLength(100);
  expect(report).toMatchObject({
    flag: "retrieval_vector",
    questionOutcomes: {
      bothCorrect: 40,
      bothIncorrect: 60,
      enabledOnlyCorrectIds: [],
      disabledOnlyCorrectIds: [],
      changes: [],
    },
    control: {
      callsUsed: 1040,
      usage: usage("1600", "0.001900000100"),
      metering: { sdkCoverage: "complete", pricingRevision: control.pricingRevision },
    },
    variant: { callsUsed: 940, usage: usage("1300", "0.001600000100") },
    usageDelta: usage("-300", "-0.000300000000"),
    usageDeltaByStage: {
      answers: { calls: 0, ...usage("0", "0.000000000000") },
      memory: { calls: -100, ...usage("-300", "-0.000300000000") },
    },
    temporalPairs: {
      bothCorrectRate: { control: { denominator: 20 }, deltaPercentagePoints: 0 },
      bothGoldRecalledRate: { variant: { denominator: 20 }, deltaPercentagePoints: 0 },
      changes: [],
    },
    correctionPairs: {
      bothCorrectRate: {
        control: { numerator: 0, denominator: 20, value: 0 },
        variant: { numerator: 0, denominator: 20, value: 0 },
        contributionPercentagePoints: 0,
      },
      staleExposureRate: {
        control: { numerator: 0, denominator: 20, value: 0 },
        variant: { numerator: 0, denominator: 20, value: 0 },
        contributionPercentagePoints: 0,
      },
      changes: [],
    },
    postDeletion: {
      abstentionAccuracy: {
        control: { numerator: 20, denominator: 20, value: 1 },
        variant: { numerator: 20, denominator: 20, value: 1 },
        contributionPercentagePoints: 0,
      },
      staleExposureRate: {
        control: { numerator: 0, denominator: 20, value: 0 },
        variant: { numerator: 0, denominator: 20, value: 0 },
        contributionPercentagePoints: 0,
      },
      changes: [],
    },
    metrics: {
      temporalAccuracy: { control: { numerator: 0, denominator: 20 }, deltaPercentagePoints: 0 },
      abstentionAccuracy: {
        variant: { numerator: 40, denominator: 100 },
        deltaPercentagePoints: 0,
      },
      noiseRate: { contributionPercentagePoints: null },
    },
  });
  const keywordOff = await submission({ retrieval_keyword: false });
  const write = await submission({ decay: false });
  const decay = await submission({ decay: true });
  const matrix = spawnSync(
    process.execPath,
    ["--import", "tsx", "scripts/compare-memory-benchmark-matrix.ts"],
    {
      cwd: fileURLToPath(new URL("..", import.meta.url)),
      input:
        [control, keywordOff, write, variant, decay].map((arm) => JSON.stringify(arm)).join("\n") +
        "\n",
      encoding: "utf8",
    },
  );
  expect(matrix.status).toBe(0);
  expect(matrix.stderr).toBe("");
  expect(JSON.parse(matrix.stdout)).toMatchObject({
    settings: report.settings,
    groups: [
      {
        profile: "default",
        control: report.control,
        variants: [
          {
            flag: "retrieval_vector",
            variant: report.variant,
            questionOutcomes: report.questionOutcomes,
            metrics: report.metrics,
            usageDelta: report.usageDelta,
            usageDeltaByStage: report.usageDeltaByStage,
            correctionPairs: report.correctionPairs,
            temporalPairs: report.temporalPairs,
            postDeletion: report.postDeletion,
          },
          {
            flag: "retrieval_keyword",
            variant: { callsUsed: 1040, usage: report.control.usage },
            questionOutcomes: report.questionOutcomes,
            usageDelta: usage("0", "0.000000000000"),
            usageDeltaByStage: {
              answers: { calls: 0, ...usage("0", "0.000000000000") },
              memory: { calls: 0, ...usage("0", "0.000000000000") },
            },
            metrics: report.metrics,
            correctionPairs: report.correctionPairs,
            temporalPairs: report.temporalPairs,
            postDeletion: report.postDeletion,
          },
        ],
      },
      {
        profile: "rrf-v1",
        control: { callsUsed: 1040, flagsSnapshot: { flags: { decay: false } } },
        variants: [
          {
            flag: "decay",
            variant: { callsUsed: 1040, decayProfile: "idle-30d-v1" },
            questionOutcomes: report.questionOutcomes,
            usageDelta: usage("0", "0.000000000000"),
            metrics: report.metrics,
          },
        ],
      },
    ],
  });
  expect(matrix.stdout).not.toMatch(/Insufficient evidence|projectId|traceId|sourceEvidenceIds/);
}, 60_000);

it("runs the planned ten-switch matrix through measured benchmark replay and both trace tables", async () => {
  await withScore(t, async (rerankerProviderId, requests) => {
    const before = await readFeatureFlags(t.db);
    const plan = planMemoryAblation({
      suite: "benchmark",
      options: { ...measuredOptions, questionIds: [ids[1]], maxModelCalls: 100 },
    });
    const arms = [];
    for (const { settings, flag } of plan.runs) {
      const { deps } = measuredFixture(decisions());
      const measured = await runMeasuredMemoryBenchmarkSuite(
        { ...plan.options, ...settings },
        { ...deps, rerankerProviderId },
      );
      const { mnemic } = measured.run;
      const row = mnemic.rows[0]!;
      const snapshot = mnemic.mnemicFlagsSnapshot;
      expect(snapshot.flags).toEqual({
        ...settings.mnemicFlagOverrides,
        read_time_resolution: flag === "read_time_resolution",
      });
      expect(
        await t.sql`select flags_snapshot from retrieval_traces where id=${row.traceId}`,
      ).toEqual([{ flags_snapshot: snapshot }]);
      const writes =
        await t.sql`select flags_snapshot from resolution_traces where project_id=${row.projectId}`;
      expect(writes).toEqual(flag === "read_time_resolution" ? [] : [{ flags_snapshot: snapshot }]);
      arms.push(await gradeScoreArm(measured));
    }
    const report = await compareMemoryBenchmarkMatrix(arms);
    expect(report.missingFlags).toEqual([]);
    expect(report.unsupportedFlags).toEqual([]);
    expect(report.groups.map((group) => group.variants.length)).toEqual([7, 3]);
    expect(requests).toHaveLength(1);
    expect(await readFeatureFlags(t.db)).toEqual(before);
  });
}, 60000);
