import { afterAll, beforeAll, expect, it, vi } from "vitest";
import type { Message } from "../scripts/benchmark-answer.js";
import { runBenchmarkMnemic } from "../scripts/benchmark-mnemic.js";
import { buildMemoryBenchmark } from "../scripts/memory-benchmark.js";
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
