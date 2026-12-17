import { afterAll, beforeAll, expect, it, vi } from "vitest";
import type { Message } from "../scripts/benchmark-answer.js";
import { prepareMemoryBaselineReview } from "../scripts/memory-baseline-review.js";
import { runBenchmarkMnemic, runMemoryBenchmarkSuite } from "../scripts/benchmark-mnemic.js";
import { buildMemoryBenchmark } from "../scripts/memory-benchmark.js";
import { prepareMemoryBenchmarkReview } from "../scripts/memory-benchmark-review.js";
import { readFeatureFlags } from "../src/flags/repository.js";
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
  { maxModelCalls: 0 },
  { mnemicFlagOverrides: { read_time_reinforcement: true } },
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
  { mnemicFlagOverrides: { read_time_reinforcement: true } },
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
}, 60_000);
