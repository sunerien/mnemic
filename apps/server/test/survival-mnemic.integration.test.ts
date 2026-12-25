import { planMemoryAblation } from "../scripts/ablation-plan.js";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { readFeatureFlags, updateFeatureFlags } from "../src/flags/repository.js";
import type { MeasuredVectorModel } from "../scripts/benchmark-usage.js";
import { compareSurvivalAblation } from "../scripts/survival-ablation.js";
import { prepareSurvivalReview, scoreSurvivalPair } from "../scripts/survival-pair-scoring.js";
import { planSurvivalRun } from "../scripts/survival-preflight.js";
import { runMeasuredSurvivalPair, runSurvivalPair } from "../scripts/survival-pair.js";
import { runSurvivalMnemic } from "../scripts/survival-mnemic.js";
import { buildMemorySurvivalDataset } from "../scripts/memory-survival-dataset.js";
import { createProvider } from "../src/providers/repository.js";
import { setupTestDb, type TestDb } from "./db-helper.js";
import { durableModels, candidate } from "./fixtures/durable-models.js";
import { TEST_MASTER_KEY } from "./test-keys.js";
import { withScore } from "./fixtures/score-provider.js";
import { compareSurvivalMatrix, compareSurvivalProfiles } from "../scripts/survival-matrix.js";
import { QWEN_RERANKER_MODEL } from "@mnemic/shared/management";

const [first, second] = buildMemorySurvivalDataset().projects;
const [at50, at100, at500] = first!.questions.filter(({ kind }) => kind === "current-choice");
const secondAt50 = second!.questions.find(({ checkpoint }) => checkpoint === 50)!;
const providerName = "survival-offline";
let t: TestDb;
beforeAll(async () => {
  t = await setupTestDb({ isolated: true });
  await createProvider(t.db, TEST_MASTER_KEY, {
    name: providerName,
    protocol: "openai-compatible",
    baseUrl: "https://example.invalid",
    apiKey: "offline",
    models: { extraction: "extract", embedding: "embed" },
  });
}, 180_000);
afterAll(async () => {
  await t?.close();
});

function setup(output: unknown) {
  const models = durableModels();
  models.output(output);
  const answerModel = {
    countInputTokens: vi.fn((_messages: readonly unknown[]) => 25),
    answer: vi.fn(
      async (_messages: readonly { role: string; content: string }[]) => "offline answer",
    ),
  };
  return {
    models,
    answerModel,
    deps: {
      db: t.db,
      masterKey: TEST_MASTER_KEY,
      providerName,
      factory: models.factory,
      answerModel,
    },
  };
}

it("answers at each cutoff after writeback and keeps probe turns out of evidence", async () => {
  const { models, answerModel, deps } = setup([]);
  let extraction = 0;
  const generate = models.generate.getMockImplementation()!;
  const updates = new Map([
    [7, candidate()],
    [20, candidate({ value: "SQLite", assertion_intent: "UPDATE", valid_time: "2026-11-09" })],
    [25, candidate({ value: "MySQL", assertion_intent: "UPDATE", valid_time: "2026-11-14" })],
  ]);
  models.generate.mockImplementation(async () => {
    extraction++;
    const fact = updates.get(extraction);
    models.output(fact ? [fact] : []);
    return generate();
  });
  const observed: number[] = [];
  answerModel.answer.mockImplementation(async () => {
    observed.push(extraction);
    return "offline answer";
  });
  const report = await runSurvivalMnemic(
    { inputTokenBudget: 25, questionIds: [secondAt50.id, at100!.id, at500!.id, at50!.id] },
    deps,
  );
  expect(observed).toEqual([50, 100, 500, 550]);
  expect(report).toMatchObject({ datasetId: "mnemic-survival-v1", method: "mnemic" });
  expect(
    report.rows.map(({ questionId, untilSessionId, status }) => [
      questionId,
      untilSessionId,
      status,
    ]),
  ).toEqual(
    [at50!, at100!, at500!, secondAt50].map((question) => [
      question.id,
      question.untilSessionId,
      "answered",
    ]),
  );
  const [early, later, last, other] = report.rows;
  expect(later!.projectId).toBe(early!.projectId);
  expect(other!.projectId).not.toBe(early!.projectId);
  expect(early!.beliefVersionIds).toHaveLength(1);
  expect(later!.beliefVersionIds).toEqual(early!.beliefVersionIds);
  expect(last!.beliefVersionIds).toEqual(early!.beliefVersionIds);
  expect(other!.beliefVersionIds).toEqual([]);
  expect(report.rows.map((row) => row.sourceEvidenceIds)).toEqual([
    ["database-s25-message"],
    ["database-s25-message"],
    ["database-s25-message"],
    [],
  ]);
  expect(answerModel.answer.mock.calls[0]![0]).toBe(answerModel.countInputTokens.mock.calls[0]![0]);
  expect(answerModel.answer.mock.calls[0]![0][0]?.content).toContain("MySQL");
  expect(answerModel.answer.mock.calls[3]![0][0]?.content).not.toContain("MySQL");
  const traces = await t.sql`
    select id, project_id, reinforce_enabled
    from retrieval_traces where id in ${t.sql(report.rows.map((row) => row.traceId))}
  `;
  expect(traces).toHaveLength(4);
  for (const row of report.rows) {
    expect(traces).toContainEqual({
      id: row.traceId,
      project_id: row.projectId,
      reinforce_enabled: false,
    });
  }
  const [origin] = await t.sql`
    select c.title from belief_versions v
    join observations o on o.id = v.source_observation_id
    join messages m on m.id = o.evidence_id
    join conversations c on c.id = m.conversation_id
    where v.id = ${early!.beliefVersionIds[0]!}
  `;
  expect(origin?.title).toBe(first!.sessions[24]!.id);
  const source = await t.sql`
    select m.raw_text from messages m join conversations c on c.id = m.conversation_id
    where c.project_id = ${early!.projectId} order by c.id
  `;
  expect(source.map(({ raw_text }) => raw_text)).toEqual(
    first!.sessions.map(({ messages }) => messages[0].text),
  );
}, 30_000);

it("reviews selected version sources against the probe's gold even on overflow", async () => {
  const { models, answerModel, deps } = setup([]);
  const generate = models.generate.getMockImplementation()!;
  let session = 0;
  models.generate.mockImplementation(async () => {
    session++;
    models.output(session === 25 ? [candidate({ value: "MySQL" })] : []);
    return generate();
  });
  const pair = await runSurvivalPair(
    {
      ...pairOptions,
      inputTokenBudget: 24,
      questionIds: first!.questions.slice(0, 3).map((q) => q.id),
    },
    { ...deps, model: { ...answerModel, embed: () => [1, 0] } },
  );
  const draft = prepareSurvivalReview(JSON.parse(JSON.stringify(pair)));
  expect(draft.pair.rows[0]!.mnemic.sourceEvidenceIds).toEqual(["database-s25-message"]);
  expect(answerModel.answer).not.toHaveBeenCalled();
  const { questionReviews } = scoreSurvivalPair(draft);
  expect(questionReviews.map(({ mnemic }) => mnemic)).toMatchObject([
    {
      outcome: "context-overflow",
      selectedGoldEvidenceIds: [],
      missingGoldEvidenceIds: ["database-s7-message"],
    },
    {
      selectedGoldEvidenceIds: ["database-s25-message"],
      missingGoldEvidenceIds: ["database-s20-message"],
    },
    { selectedGoldEvidenceIds: ["database-s25-message"], missingGoldEvidenceIds: [] },
  ]);
});

it("aligns sources with ranked versions even when one decision has later corroboration", async () => {
  const { models, deps } = setup([]);
  const generate = models.generate.getMockImplementation()!;
  let session = 0;
  models.generate.mockImplementation(async () => {
    session++;
    if (session === 7 || session === 13) models.output([candidate()]);
    else if (session === 20) models.output([candidate({ attribute: "queue", value: "Redis" })]);
    else models.output([]);
    return generate();
  });
  const { rows } = await runSurvivalMnemic({ inputTokenBudget: 25, questionIds: [at50!.id] }, deps);
  const versions = await t.sql`
    select current_version_id, attribute, evidence_count from beliefs
    where project_id = ${rows[0]!.projectId}
  `;
  expect(versions).toHaveLength(2);
  expect(versions.find((v) => v.attribute === "database")?.evidence_count).toBe(2);
  const ids = rows[0]!.beliefVersionIds;
  expect(ids).toHaveLength(2);
  expect(rows[0]!.sourceEvidenceIds).toEqual(
    ids.map((id) => {
      const version = versions.find((v) => v.current_version_id === id)!;
      return version.attribute === "database" ? "database-s7-message" : "database-s20-message";
    }),
  );
});

it("stops before generation if a selected version loses its source observation", async () => {
  const { models, answerModel, deps } = setup([]);
  const generate = models.generate.getMockImplementation()!;
  let session = 0;
  models.generate.mockImplementation(async () => {
    session++;
    if (session === 50) {
      const changed = await t.sql`
        update belief_versions v set source_observation_id = null
        from beliefs b where b.current_version_id = v.id and b.subject = 'source-check'
      `;
      expect(changed.count).toBe(1);
    }
    models.output(session === 7 ? [candidate({ subject: "source-check" })] : []);
    return generate();
  });
  await expect(
    runSurvivalMnemic({ inputTokenBudget: 25, questionIds: [at50!.id] }, deps),
  ).rejects.toThrow("INVALID_SURVIVAL_MNEMIC_SOURCES");
  expect(answerModel.countInputTokens).not.toHaveBeenCalled();
  expect(answerModel.answer).not.toHaveBeenCalled();
});

it("skips generation when the complete request exceeds the budget", async () => {
  const { answerModel, deps } = setup([]);
  const report = await runSurvivalMnemic({ inputTokenBudget: 24, questionIds: [at50!.id] }, deps);
  expect(report.rows).toMatchObject([
    { questionId: at50!.id, status: "context-overflow", inputTokens: 25 },
  ]);
  expect(report.rows[0]).not.toHaveProperty("answer");
  expect(answerModel.answer).not.toHaveBeenCalled();
});

it("rejects invalid selection before creating a project or invoking an adapter", async () => {
  const { models, answerModel, deps } = setup([]);
  const before = await t.sql`select id from projects order by id`;
  await expect(
    runSurvivalMnemic({ inputTokenBudget: 25, questionIds: [at50!.id, "unknown"] }, deps),
  ).rejects.toThrow("UNKNOWN_BENCHMARK_QUESTION");
  expect(await t.sql`select id from projects order by id`).toEqual(before);
  expect(models.generate).not.toHaveBeenCalled();
  expect(answerModel.answer).not.toHaveBeenCalled();
});

it("stops on degraded extraction before answering a checkpoint", async () => {
  const { models, answerModel, deps } = setup({ invalid: true });
  await expect(
    runSurvivalMnemic({ inputTokenBudget: 25, questionIds: [at50!.id] }, deps),
  ).rejects.toThrow("SURVIVAL_EXTRACTION_DEGRADED");
  expect(models.generate).toHaveBeenCalledTimes(2);
  expect(answerModel.answer).not.toHaveBeenCalled();
});

const pairOptions = {
  inputTokenBudget: 25,
  topK: 1,
  generationModel: "offline-answer@1",
  embeddingModel: "offline-embedding@1",
  extractionModel: "offline-extraction@1",
  seed: 42,
};

it("scores two independent project runs through the offline batch CLI", async () => {
  const { models, answerModel, deps } = setup([]);
  const model = { ...answerModel, embed: vi.fn(() => [1, 0]) };
  const drafts = [];
  for (const probe of [secondAt50, at50!]) {
    const pair = await runSurvivalPair(
      { ...pairOptions, questionIds: [probe.id], maxModelCalls: 104 },
      { ...deps, model },
    );
    const draft = prepareSurvivalReview(pair);
    drafts.push({
      ...draft,
      grades: draft.grades.map((grade) => ({
        ...grade,
        outcome: grade.method === "mnemic" ? "correct" : "abstain",
      })),
    });
  }
  expect(models.generate).toHaveBeenCalledTimes(100);
  expect(models.embedding).toHaveBeenCalledTimes(2);
  expect(model.embed).toHaveBeenCalledTimes(102);
  expect(model.answer).toHaveBeenCalledTimes(4);

  const result = spawnSync(
    process.execPath,
    ["--import", "tsx", "scripts/evaluate-survival-batch.ts"],
    {
      cwd: fileURLToPath(new URL("..", import.meta.url)),
      env: { DATABASE_URL: "unusable" },
      encoding: "utf8",
      input: JSON.stringify(drafts),
      timeout: 10_000,
    },
  );
  expect(result.status, result.stderr).toBe(0);
  expect(result.stderr).toBe("");
  const report = JSON.parse(result.stdout);
  expect(report.status).toBe("insufficient-data");
  expect(report.totalModelCalls).toBe("208");
  expect(report.batches.map((part: { projectIds: string[] }) => part.projectIds)).toEqual([
    [first!.id],
    [second!.id],
  ]);
  expect(report.checkpoints[0].diagnostics).toMatchObject({
    jointlyGradedQuestions: 2,
    mnemicOnlyCorrectIds: [at50!.id, secondAt50.id],
  });
  expect(result.stdout).not.toMatch(/offline answer|PostgreSQL|referenceAnswer|unusable/);
}, 30_000);

it("compares independently replayed projects with and without vector retrieval", async () => {
  const { models, answerModel, deps } = setup([]);
  const model = { ...answerModel, embed: vi.fn(() => [1, 0]) };
  async function replay(vector: boolean) {
    const submissions = [];
    for (const probe of [at50!, secondAt50]) {
      const pair = await runSurvivalPair(
        {
          ...pairOptions,
          questionIds: [probe.id],
          maxModelCalls: 104,
          mnemicFlagOverrides: { retrieval_vector: vector },
        },
        { ...deps, model },
      );
      const draft = prepareSurvivalReview(pair);
      submissions.push({
        ...draft,
        grades: draft.grades.map((grade) => ({
          ...grade,
          outcome: vector || probe === secondAt50 ? "correct" : "incorrect",
        })),
      });
    }
    return submissions;
  }
  const control = await replay(true);
  const variant = await replay(false);
  expect(models.generate).toHaveBeenCalledTimes(200);
  expect(models.embedding).toHaveBeenCalledTimes(2);
  expect(model.embed).toHaveBeenCalledTimes(204);
  expect(model.answer).toHaveBeenCalledTimes(8);
  const result = spawnSync(
    process.execPath,
    ["--import", "tsx", "scripts/compare-survival-ablation.ts"],
    {
      cwd: fileURLToPath(new URL("..", import.meta.url)),
      env: { DATABASE_URL: "unusable" },
      encoding: "utf8",
      input: JSON.stringify({ control, variant }),
      timeout: 10_000,
    },
  );
  expect(result.status, result.stderr).toBe(0);
  const report = JSON.parse(result.stdout);
  expect(report).toMatchObject({
    flag: "retrieval_vector",
    control: { totalModelCalls: "208" },
    variant: { totalModelCalls: "206" },
  });
  expect(report.checkpoints[0]).toMatchObject({
    checkpoint: 50,
    jointlyGradedQuestions: 2,
    losses: [at50!.id],
    deltaPercentagePoints: -50,
  });
  expect(result.stdout).not.toMatch(/offline answer|PostgreSQL|referenceAnswer|unusable/);

  const matrix = spawnSync(
    process.execPath,
    ["--import", "tsx", "scripts/compare-survival-matrix.ts"],
    {
      cwd: fileURLToPath(new URL("..", import.meta.url)),
      env: { DATABASE_URL: "unusable" },
      encoding: "utf8",
      input: [control, variant].map((record) => JSON.stringify(record)).join("\n"),
      timeout: 10_000,
    },
  );
  expect(matrix.status, matrix.stderr).toBe(0);
  const comparison = JSON.parse(matrix.stdout);
  expect(comparison.control).toEqual(report.control);
  expect(comparison.variants).toEqual([{ flag: "retrieval_vector", ...report.variant }]);
  expect(comparison.checkpoints[0].variants).toMatchObject([
    {
      flag: "retrieval_vector",
      losses: [at50!.id],
      deltaPercentagePoints: -50,
      contributionPercentagePoints: 50,
    },
  ]);
  expect(matrix.stdout).not.toMatch(/offline answer|PostgreSQL|referenceAnswer|unusable/);
}, 30_000);

it("pins the effective flags across writeback, recall, and scoring when stored flags change", async () => {
  const { models, answerModel, deps } = setup([]);
  const before = await readFeatureFlags(t.db);
  const expected = {
    ...before,
    flags: { ...before.flags, read_time_reinforcement: false },
  };
  const generate = models.generate.getMockImplementation()!;
  let session = 0;
  let updatedRevision = before.revision;
  models.generate.mockImplementation(async () => {
    session++;
    if (session === 1) {
      const { snapshot } = await updateFeatureFlags(t.db, {
        expected_revision: before.revision,
        flags: { ...before.flags, retrieval_vector: false, authority_resolution: false },
      });
      updatedRevision = snapshot.revision;
    }
    models.output(
      session === 7
        ? [candidate()]
        : session === 20
          ? [candidate({ value: "MySQL", assertion_intent: "UPDATE", valid_time: "2026-11-14" })]
          : [],
    );
    return generate();
  });
  try {
    const pair = await runSurvivalPair(
      { ...pairOptions, questionIds: [at50!.id, at100!.id] },
      { ...deps, model: { ...answerModel, embed: () => [1, 0] } },
    );
    expect(pair.rows.map(({ mnemic }) => mnemic.sourceEvidenceIds)).toEqual([
      ["database-s20-message"],
      ["database-s20-message"],
    ]);
    const traceIds = pair.rows.map(({ mnemic }) => mnemic.traceId);
    const retrieval = await t.sql`
      select flags_snapshot from retrieval_traces where id in ${t.sql(traceIds)}
    `;
    expect(retrieval.map(({ flags_snapshot }) => flags_snapshot)).toEqual([expected, expected]);
    const resolution = await t.sql`
      select flags_snapshot from resolution_traces where project_id = ${pair.rows[0]!.mnemic.projectId}
    `;
    expect(resolution.map(({ flags_snapshot }) => flags_snapshot)).toEqual([expected]);
    expect(pair.mnemicFlagsSnapshot).toEqual(expected);
    expect((await readFeatureFlags(t.db)).flags).toEqual({
      ...before.flags,
      retrieval_vector: false,
      authority_resolution: false,
    });
    const draft = prepareSurvivalReview(JSON.parse(JSON.stringify(pair)));
    expect(draft.pair.mnemicFlagsSnapshot).toEqual(expected);
    expect(scoreSurvivalPair(draft).mnemicFlagsSnapshot).toEqual(expected);
  } finally {
    await updateFeatureFlags(t.db, { expected_revision: updatedRevision, flags: before.flags });
  }
});

it("disables Mnemic vector queries for one run while the vector baseline still executes", async () => {
  const { models, answerModel, deps } = setup([]);
  const before = await readFeatureFlags(t.db);
  const model = { ...answerModel, embed: vi.fn(() => [1, 0]) };
  const pair = await runSurvivalPair(
    { ...pairOptions, questionIds: [at50!.id], mnemicFlagOverrides: { retrieval_vector: false } },
    { ...deps, model },
  );
  expect(pair.mnemicFlagsSnapshot.flags.retrieval_vector).toBe(false);
  expect(models.embedding).not.toHaveBeenCalled();
  expect(model.embed).toHaveBeenCalledTimes(51);
  expect(await readFeatureFlags(t.db)).toEqual(before);
});

it("pairs the same probes and records a one-sided overflow without answering it", async () => {
  const { models, answerModel, deps } = setup([]);
  const countInputTokens = vi.fn((messages: readonly { role: string; content: string }[]) =>
    // An actual source session is supplied to the vector baseline alone.
    messages.length === 3 ? 26 : 25,
  );
  const model = {
    countInputTokens,
    answer: answerModel.answer,
    embed: vi.fn(() => [1, 0]),
  };
  const report = await runSurvivalPair(
    { ...pairOptions, questionIds: [at100!.id, at50!.id], maxModelCalls: 206 },
    { ...deps, model },
  );
  expect(report).toMatchObject({
    ...pairOptions,
    schemaVersion: 1,
    datasetId: "mnemic-survival-v1",
    modelCallBudget: { limit: 206, used: 206 },
  });
  expect(report.rows.map(({ questionId }) => questionId)).toEqual([at50!.id, at100!.id]);
  for (const [index, row] of report.rows.entries()) {
    const question = [at50!, at100!][index]!;
    expect(row).toMatchObject({
      questionId: question.id,
      mnemic: {
        questionId: question.id,
        untilSessionId: question.untilSessionId,
        status: "answered",
        inputTokens: 25,
        answer: "offline answer",
      },
      vectorMemory: {
        questionId: question.id,
        sessionIds: [first!.sessions[0]!.id],
        status: "context-overflow",
        inputTokens: 26,
      },
    });
    expect(row.vectorMemory).not.toHaveProperty("answer");
    expect(row.mnemic.traceId).toMatch(/^[a-f0-9-]{36}$/);
  }
  expect(models.generate).toHaveBeenCalledTimes(100);
  expect(model.embed).toHaveBeenCalledTimes(102);
  expect(countInputTokens).toHaveBeenCalledTimes(4);
  expect(model.answer).toHaveBeenCalledTimes(2);
  const plan = planSurvivalRun({
    options: { ...pairOptions, questionIds: [at100!.id, at50!.id] },
  });
  expect(plan.calls).toEqual({
    mnemic: {
      extractionFirstAttempts: models.generate.mock.calls.length,
      queryEmbeddingsIfEnabled: models.embedding.mock.calls.length,
      indexEmbeddings: null,
      maxAnswers: report.rows.length,
    },
    vectorMemory: {
      sessionEmbeddings: model.embed.mock.calls.length - report.rows.length,
      queryEmbeddings: report.rows.length,
      maxAnswers: report.rows.length,
    },
  });
  const counted = countInputTokens.mock.calls.map(([messages]) => messages);
  for (const [messages] of model.answer.mock.calls) expect(counted).toContain(messages);
  const draft = prepareSurvivalReview(JSON.parse(JSON.stringify(report)));
  expect(draft.grades).toEqual(
    [at50!, at100!].map(({ id }) => ({
      questionId: id,
      method: "mnemic",
      outcome: null,
    })),
  );
  expect(draft.pair.rows[0]?.mnemic.projectId).toBe(report.rows[0]?.mnemic.projectId);
  const scored = scoreSurvivalPair({
    ...draft,
    grades: draft.grades.map((entry) => ({
      ...entry,
      outcome: entry.questionId === at50!.id ? "incorrect" : null,
    })),
  });
  expect(scored.modelCallBudget).toEqual({ limit: 206, used: 206 });
  expect(scored.checkpoints[0]).toMatchObject({
    mnemic: { outcomeCounts: { incorrect: 1, missing: 59 } },
    vectorMemory: { outcomeCounts: { "context-overflow": 1, missing: 59 } },
    diagnostics: {
      excludedIds: [at50!.id],
      missesByGoldCoverage: {
        mnemic: { complete: [], partial: [], none: [at50!.id], unknown: [] },
        vectorMemory: { complete: [], partial: [], none: [], unknown: [] },
      },
    },
  });
  expect(scored.checkpoints[1]!.diagnostics.missesByGoldCoverage.mnemic.none).toEqual([]);
  expect(scored.questionReviews[0]).toMatchObject({
    questionId: at50!.id,
    goldEvidenceIds: [first!.sessions[24]!.messages[0].id],
    mnemic: {
      traceId: report.rows[0]!.mnemic.traceId,
      outcome: "incorrect",
      sourceEvidenceIds: [],
      selectedGoldEvidenceIds: [],
      missingGoldEvidenceIds: [first!.sessions[24]!.messages[0].id],
    },
    vectorMemory: {
      outcome: "context-overflow",
      sessionIds: [first!.sessions[0]!.id],
      selectedGoldEvidenceIds: [],
      missingGoldEvidenceIds: [first!.sessions[24]!.messages[0].id],
    },
  });
});

it.each([
  { seed: 1.5 },
  { maxModelCalls: 1.5 },
  { resolutionExperiment: "other" },
  { resolutionExperiment: "read", mnemicFlagOverrides: { read_time_reinforcement: true } },
  { resolutionExperiment: "write", mnemicFlagOverrides: { read_time_reinforcement: true } },
  { mnemicFlagOverrides: { read_time_reinforcement: 1 } },
  { mnemicFlagOverrides: { retrieval_time: 1 } },
  { mnemicFlagOverrides: { decay: true } },
  {
    resolutionExperiment: "write",
    mnemicFlagOverrides: { decay: true, read_time_reinforcement: true },
  },
  { mnemicFlagOverrides: { read_time_resolution: true } },
])("rejects invalid pair metadata before database writes or model calls (%j)", async (invalid) => {
  const { models, answerModel, deps } = setup([]);
  const model = { ...answerModel, embed: vi.fn(() => [1, 0]) };
  const before = await t.sql`select id from projects order by id`;
  await expect(
    runSurvivalPair({ ...pairOptions, ...invalid, questionIds: [at50!.id] }, { ...deps, model }),
  ).rejects.toThrow();
  expect(await t.sql`select id from projects order by id`).toEqual(before);
  expect(models.generate).not.toHaveBeenCalled();
  expect(model.embed).not.toHaveBeenCalled();
  expect(model.answer).not.toHaveBeenCalled();
});

it.each([
  { phase: "extraction retry", limit: 1, output: "invalid-extraction", calls: [1, 0, 0, 0] },
  { phase: "Mnemic indexing", limit: 1, output: [candidate()], calls: [1, 0, 0, 0] },
  { phase: "Mnemic query", limit: 50, output: [], calls: [50, 0, 0, 0] },
  { phase: "vector embedding", limit: 53, output: [], calls: [50, 1, 1, 1] },
  { phase: "vector answer", limit: 103, output: [], calls: [50, 1, 51, 1] },
])("stops at the budget during $phase", async ({ limit, output, calls }) => {
  const { models, answerModel, deps } = setup(output);
  const model = { ...answerModel, embed: vi.fn(() => [1, 0]) };
  await expect(
    runSurvivalPair(
      { ...pairOptions, questionIds: [at50!.id], maxModelCalls: limit },
      { ...deps, model },
    ),
  ).rejects.toThrow("SURVIVAL_MODEL_CALL_BUDGET_EXHAUSTED");
  expect([
    models.generate.mock.calls.length,
    models.embedding.mock.calls.length,
    model.embed.mock.calls.length,
    model.answer.mock.calls.length,
  ]).toEqual(calls);
  if (limit <= 50) expect(model.countInputTokens).not.toHaveBeenCalled();
});

const measuredOptions = {
  ...pairOptions,
  extractionModel: "extract",
  embeddingModel: "embed",
  questionIds: [at50!.id],
  maxModelCalls: 104,
};

function measuredFixture() {
  const { models, answerModel, deps } = setup([]);
  const dollars = (amount: string) => ({ currency: "USD", amount });
  const model = {
    countInputTokens: answerModel.countInputTokens,
    answer: vi.fn(async () => ({
      value: "private answer",
      usage: { totalTokens: "9007199254740993", estimatedCost: dollars("0.000000000001") },
    })),
    embed: vi.fn(() => ({
      value: [1, 0],
      usage: { totalTokens: "2", estimatedCost: dollars("0.000000000003") },
    })),
  };
  const pricingJson = JSON.stringify({
    currency: "USD",
    rates: ["extraction", "embedding"].map((slot) => ({
      provider_name: providerName,
      slot,
      model_id: slot === "embedding" ? "embed" : "extract",
      effective_from: "2020-01-01T00:00:00Z",
      input_per_million: "1",
      output_per_million: "2",
    })),
  });
  const { answerModel: _answer, ...replay } = deps;
  return { models, model, deps: { ...replay, model, pricingJson } };
}

it("meters each Survival method separately including extraction retries, indexing and both answers", async () => {
  const { models, model, deps } = measuredFixture();
  const generate = models.generate.getMockImplementation()!;
  models.generate
    .mockImplementationOnce(async () => ({
      ...(await generate()),
      content: [{ type: "text", text: "invalid json" }],
    }))
    .mockImplementationOnce(async () => ({
      ...(await generate()),
      content: [{ type: "text", text: JSON.stringify([candidate()]) }],
    }));
  const pair = await runMeasuredSurvivalPair({ ...measuredOptions, maxModelCalls: 106 }, deps);
  expect(models.generate).toHaveBeenCalledTimes(51);
  expect(models.embedding).toHaveBeenCalledTimes(2);
  expect(model.answer).toHaveBeenCalledTimes(2);
  expect(model.embed).toHaveBeenCalledTimes(51);
  expect(pair.modelCallBudget).toEqual({ limit: 106, used: 106 });
  expect(pair.metering).toEqual({
    sdkCoverage: "complete",
    pricingRevision: expect.stringMatching(/^[0-9a-f]{64}$/),
    mnemicUsageBreakdown: {
      answers: {
        calls: 1,
        totalTokens: "9007199254740993",
        estimatedCost: { currency: "USD", amount: "0.000000000001" },
      },
      memory: {
        calls: 53,
        totalTokens: "771",
        estimatedCost: { currency: "USD", amount: "0.001026000000" },
      },
    },
    usage: {
      mnemic: {
        totalTokens: "9007199254741764",
        estimatedCost: { currency: "USD", amount: "0.001026000001" },
      },
      "vector-memory": {
        totalTokens: "9007199254741095",
        estimatedCost: { currency: "USD", amount: "0.000000000154" },
      },
    },
  });
});

it("counts each replay project once across repeated probes and retains embedding costs on overflow", async () => {
  const { models, model, deps } = measuredFixture();
  const questions = [...first!.questions.slice(0, 2), secondAt50];
  const pair = await runMeasuredSurvivalPair(
    {
      ...measuredOptions,
      inputTokenBudget: 24,
      questionIds: questions.map((q) => q.id),
      maxModelCalls: 206,
    },
    deps,
  );
  expect(new Set(pair.rows.map((row) => row.mnemic.projectId)).size).toBe(2);
  expect(models.generate).toHaveBeenCalledTimes(100);
  expect(models.embedding).toHaveBeenCalledTimes(3);
  expect(model.embed).toHaveBeenCalledTimes(103);
  expect(model.answer).not.toHaveBeenCalled();
  expect(prepareSurvivalReview(pair).pair.metering?.mnemicUsageBreakdown).toEqual({
    answers: { calls: 0, totalTokens: null, estimatedCost: null },
    memory: { calls: 103, ...pair.metering.usage.mnemic },
  });
  expect(pair.metering.usage).toEqual({
    mnemic: { totalTokens: "1509", estimatedCost: { currency: "USD", amount: "0.002009000000" } },
    "vector-memory": {
      totalTokens: "206",
      estimatedCost: { currency: "USD", amount: "0.000000000309" },
    },
  });
});

it("keeps token totals when SDK prices are missing and vector currencies differ", async () => {
  const { model, deps } = measuredFixture();
  const { pricingJson: _prices, ...unpriced } = deps;
  model.embed.mockReturnValueOnce({
    value: [1, 0],
    usage: { totalTokens: "0", estimatedCost: { currency: "EUR", amount: "0.000000000000" } },
  });
  const pair = await runMeasuredSurvivalPair(
    { ...measuredOptions, mnemicFlagOverrides: { retrieval_vector: false } },
    unpriced,
  );
  expect(pair.modelCallBudget?.used).toBe(103);
  expect(pair.metering).toEqual({
    sdkCoverage: "complete",
    pricingRevision: null,
    mnemicUsageBreakdown: {
      answers: {
        calls: 1,
        totalTokens: "9007199254740993",
        estimatedCost: { currency: "USD", amount: "0.000000000001" },
      },
      memory: { calls: 50, totalTokens: "750", estimatedCost: null },
    },
    usage: {
      mnemic: { totalTokens: "9007199254741743", estimatedCost: null },
      "vector-memory": { totalTokens: "9007199254741093", estimatedCost: null },
    },
  });
});

it("keeps the two answer measurements separate when one adapter receipt is missing", async () => {
  const { deps, model } = measuredFixture();
  const answer = vi.fn<MeasuredVectorModel["answer"]>(() => ({ value: "answer", usage: null }));
  answer.mockReturnValueOnce({
    value: "answer",
    usage: { totalTokens: "7", estimatedCost: { currency: "USD", amount: "0.000000000011" } },
  });
  const pair = await runMeasuredSurvivalPair(measuredOptions, {
    ...deps,
    model: { ...model, answer },
  });
  expect(answer).toHaveBeenCalledTimes(2);
  expect(pair.metering).toMatchObject({
    sdkCoverage: "complete",
    usage: {
      mnemic: { totalTokens: "760", estimatedCost: { currency: "USD", amount: "0.001003000011" } },
      "vector-memory": { totalTokens: null, estimatedCost: null },
    },
  });
});

it.each(["missing row", "wrong label"])(
  "clears only Mnemic usage on incomplete SDK coverage (%s)",
  async (failure) => {
    const { deps, model, models } = measuredFixture();
    if (failure === "missing row") {
      const answer = model.answer.getMockImplementation()!;
      model.answer.mockImplementationOnce(async () => {
        await t.sql`delete from model_usage where id=(select id from model_usage order by id desc limit 1)`;
        return answer();
      });
    }
    const pair = await runMeasuredSurvivalPair(
      { ...measuredOptions, embeddingModel: failure === "wrong label" ? "another-model" : "embed" },
      deps,
    );
    expect(pair.metering).toMatchObject({
      sdkCoverage: "incomplete",
      mnemicUsageBreakdown: {
        answers: { calls: 1, totalTokens: "9007199254740993" },
        memory: null,
      },
      usage: {
        mnemic: { totalTokens: null, estimatedCost: null },
        "vector-memory": { totalTokens: "9007199254741095" },
      },
    });
    expect(pair.rows[0]?.mnemic.answer).toBe("private answer");
    expect(models.generate).toHaveBeenCalledTimes(50);
    expect(model.answer).toHaveBeenCalledTimes(2);
  },
);

it("rejects missing caps and invalid prices before writing or calling models", async () => {
  const { deps, models, model } = measuredFixture();
  const before = await t.sql`select id from projects order by id`;
  const { maxModelCalls: _limit, ...uncapped } = measuredOptions;
  await expect(runMeasuredSurvivalPair(uncapped, deps)).rejects.toThrow();
  await expect(
    runMeasuredSurvivalPair(measuredOptions, { ...deps, pricingJson: "private" }),
  ).rejects.toThrow("MNEMIC_USAGE_PRICES_JSON invalid");
  expect(await t.sql`select id from projects order by id`).toEqual(before);
  expect(models.generate).not.toHaveBeenCalled();
  expect(model.answer).not.toHaveBeenCalled();
  expect(model.embed).not.toHaveBeenCalled();
});

it("enforces the same shared ceiling before the measured vector answer", async () => {
  const { deps, model } = measuredFixture();
  await expect(
    runMeasuredSurvivalPair({ ...measuredOptions, maxModelCalls: 103 }, deps),
  ).rejects.toThrow("SURVIVAL_MODEL_CALL_BUDGET_EXHAUSTED");
  expect(model.answer).toHaveBeenCalledTimes(1);
  expect(model.embed).toHaveBeenCalledTimes(51);
});

it("compares the effective-time filter on undated probes without changing writes or stored flags", async () => {
  const stored = await readFeatureFlags(t.db);
  async function run(enabled: boolean) {
    const { models, deps } = measuredFixture();
    decisionsBySession(models, {
      7: candidate({ valid_time: "2000-01-01" }),
      20: candidate({ subject: "future-project", valid_time: "2099-01-01" }),
    });
    const overrides = { retrieval_time: enabled };
    const start = Date.now();
    const pending = runMeasuredSurvivalPair(
      { ...measuredOptions, maxModelCalls: 106, mnemicFlagOverrides: overrides },
      deps,
    );
    overrides.retrieval_time = !enabled;
    const pair = await pending;
    expect(pair.modelCallBudget?.used).toBe(106);
    expect(pair.mnemicFlagsSnapshot.flags.retrieval_time).toBe(enabled);
    const row = pair.rows[0]!.mnemic;
    expect(row.sourceEvidenceIds.slice().sort()).toEqual(
      enabled ? ["database-s7-message"] : ["database-s20-message", "database-s7-message"],
    );
    const [trace] = await t.sql`select query_valid_at, flags_snapshot from retrieval_traces
      where id=${row.traceId} and project_id=${row.projectId}`;
    expect(trace!.flags_snapshot).toEqual(pair.mnemicFlagsSnapshot);
    if (enabled) {
      expect(Date.parse(trace!.query_valid_at)).toBeGreaterThanOrEqual(start);
      expect(Date.parse(trace!.query_valid_at)).toBeLessThanOrEqual(Date.now());
    } else expect(trace!.query_valid_at).toBeNull();
    expect(await t.sql`select id from beliefs where project_id=${row.projectId}`).toHaveLength(2);
    return prepareSurvivalReview(pair);
  }
  const control = await run(false);
  const variant = await run(true);
  expect(compareSurvivalAblation({ control, variant })).toMatchObject({
    flag: "retrieval_time",
    usageDelta: { totalTokens: "0", estimatedCost: { currency: "USD", amount: "0.000000000000" } },
  });
  expect(await readFeatureFlags(t.db)).toEqual(stored);
});

it("inherits the stored time filter unless explicitly disabled in standalone RRF replay", async () => {
  const before = await readFeatureFlags(t.db);
  try {
    await t.sql`update feature_flags set flags=jsonb_set(flags,'{retrieval_time}','true')`;
    const stored = await readFeatureFlags(t.db);
    for (const inherit of [true, false]) {
      const { models, deps } = setup([]);
      decisionsBySession(models, { 7: candidate({ valid_time: "2099-01-01" }) });
      const report = await runSurvivalMnemic(
        {
          questionIds: [at50!.id],
          inputTokenBudget: 25,
          resolutionExperiment: "read",
          ...(inherit ? {} : { mnemicFlagOverrides: { retrieval_time: false } }),
        },
        deps,
      );
      expect(report.mnemicFlagsSnapshot.flags.retrieval_time).toBe(inherit);
      expect(report.rows[0]!.retrievalAbstained).toBe(inherit);
      expect(report.rows[0]!.sourceEvidenceIds).toEqual(inherit ? [] : ["database-s7-message"]);
    }
    expect(await readFeatureFlags(t.db)).toEqual(stored);
  } finally {
    await t.sql`update feature_flags set flags=${JSON.stringify(before.flags)}::jsonb`;
  }
});

function decisionsBySession(
  models: ReturnType<typeof setup>["models"],
  decisions: Record<number, ReturnType<typeof candidate>> = { 7: candidate() },
) {
  const generate = models.generate.getMockImplementation()!;
  let session = 0;
  models.generate.mockImplementation(async () => {
    const fact = decisions[++session];
    models.output(fact ? [fact] : []);
    return generate();
  });
}

it.each(["write", "read"])(
  "reranks Survival %s probes and meters each successful Score request exactly once",
  async (resolutionExperiment) => {
    await withScore(t, async (id, requests) => {
      const stored = await readFeatureFlags(t.db);
      async function execute(reranker: boolean) {
        const { models, deps } = measuredFixture();
        decisionsBySession(models, {
          7: candidate(),
          20: candidate({ subject: "second-project", value: "SQLite" }),
        });
        const sources = { ...deps, rerankerProviderId: id };
        const pending = runMeasuredSurvivalPair(
          {
            ...measuredOptions,
            questionIds: [first!.questions[0]!.id, at50!.id],
            resolutionExperiment,
            maxModelCalls: 112,
            mnemicFlagOverrides: { reranker, retrieval_keyword: false },
          },
          sources,
        );
        sources.rerankerProviderId = "mutated";
        const pair = await pending;
        expect(pair.modelCallBudget?.used).toBe(reranker ? 112 : 110);
        expect(pair.metering.sdkCoverage).toBe("complete");
        expect(pair.metering.mnemicUsageBreakdown?.memory?.calls).toBe(reranker ? 56 : 54);
        for (const { mnemic } of pair.rows) {
          const sources = ["database-s7-message", "database-s20-message"];
          expect(mnemic.sourceEvidenceIds).toEqual(reranker ? sources.reverse() : sources);
          const [trace] =
            await t.sql`select candidates,flags_snapshot from retrieval_traces where id=${mnemic.traceId} and project_id=${mnemic.projectId}`;
          expect(trace!.flags_snapshot).toEqual(pair.mnemicFlagsSnapshot);
          if (reranker)
            expect(trace!.candidates[0].reranker).toMatchObject({ status: "applied", rank: 1 });
          else expect(trace!.candidates[0]).not.toHaveProperty("reranker");
        }
        return prepareSurvivalReview(pair);
      }
      const control = await execute(false);
      expect(requests).toHaveLength(0);
      const variant = await execute(true);
      expect(requests.map((a) => a.length)).toEqual([2, 2]);
      const summary = {
        rerankerProfile: { providerId: id, model: QWEN_RERANKER_MODEL, revision: 0 },
        rerankCalls: 2,
      };
      expect(scoreSurvivalPair(variant)).toMatchObject(summary);
      expect(compareSurvivalAblation({ control, variant })).toMatchObject({
        flag: "reranker",
        variantReranking: summary,
        usageDelta: { totalTokens: "26", estimatedCost: null },
      });
      expect(compareSurvivalAblation({ control: [variant], variant: [control] })).toMatchObject({
        control: summary,
        usageDelta: { totalTokens: "-26" },
      });
      const matrix = await compareSurvivalMatrix([control, variant]);
      expect(matrix.variants[0]).toMatchObject({ ...summary, flag: "reranker" });
      expect(matrix.control).not.toHaveProperty("rerankerProfile");
      expect(JSON.stringify([variant, matrix])).not.toMatch(/offline-score-private|127\.0\.0\.1/);
      expect(await readFeatureFlags(t.db)).toEqual(stored);
    });
  },
);

it("requires a capped Survival Score experiment and an explicit provider before replay", async () => {
  const { models, deps } = measuredFixture();
  const request = {
    ...measuredOptions,
    resolutionExperiment: "write",
    mnemicFlagOverrides: { reranker: true },
  };
  await expect(runMeasuredSurvivalPair(request, deps)).rejects.toThrow(
    "INVALID_BENCHMARK_RERANKER",
  );
  const plain = setup([]);
  await expect(
    runSurvivalMnemic(
      {
        inputTokenBudget: 10,
        resolutionExperiment: "read",
        mnemicFlagOverrides: { reranker: true },
      },
      plain.deps,
    ),
  ).rejects.toThrow("INVALID_BENCHMARK_RERANKER");
  expect(models.generate).not.toHaveBeenCalled();
  expect(plain.models.generate).not.toHaveBeenCalled();
});

it("stops on failed Survival Score without grading the fallback", async () => {
  await withScore(
    t,
    async (id, requests) => {
      const { models, deps, model } = measuredFixture();
      decisionsBySession(models);
      await expect(
        runMeasuredSurvivalPair(
          {
            ...measuredOptions,
            resolutionExperiment: "write",
            mnemicFlagOverrides: { reranker: true },
          },
          { ...deps, rerankerProviderId: id },
        ),
      ).rejects.toThrow("BENCHMARK_RERANK_FAILED");
      expect(requests).toHaveLength(1);
      expect(model.answer).not.toHaveBeenCalled();
    },
    true,
  );
});

it("requires an explicit experiment when the stored decay switch is enabled", async () => {
  const before = await readFeatureFlags(t.db);
  const { models, deps } = setup([]);
  const options = { inputTokenBudget: 25, resolutionExperiment: "write", questionIds: [at50!.id] };
  try {
    await t.sql`update feature_flags set flags=jsonb_set(flags,'{decay}','true')`;
    const projects = await t.sql`select id from projects order by id`;
    await expect(runSurvivalMnemic(options, deps)).rejects.toThrow(
      "unsupported feature flag enabled",
    );
    expect(models.generate).not.toHaveBeenCalled();
    expect(await t.sql`select id from projects order by id`).toEqual(projects);
    const control = await runSurvivalMnemic(
      { ...options, mnemicFlagOverrides: { decay: false } },
      deps,
    );
    expect(control.mnemicFlagsSnapshot.flags.decay).toBe(false);
    expect(control).not.toHaveProperty("decayProfile");
    expect((await readFeatureFlags(t.db)).flags.decay).toBe(true);
  } finally {
    await t.sql`update feature_flags set flags=${JSON.stringify(before.flags)}::jsonb`;
  }
});

it.each(["write", "read"])(
  "projects salience after 30 idle days for the %s RRF arm only",
  async (resolutionExperiment) => {
    const stored = await readFeatureFlags(t.db);
    async function execute(enabled: boolean) {
      const { models, deps } = measuredFixture();
      decisionsBySession(models, {
        7: candidate({ type: "progress", valid_time: "2000-01-01" }),
        20: candidate({ type: "fact", subject: "stable-project", valid_time: "2000-01-01" }),
      });
      const overrides = { decay: enabled, retrieval_keyword: false, retrieval_time: true };
      const pending = runMeasuredSurvivalPair(
        {
          ...measuredOptions,
          questionIds: [first!.questions[0]!.id, at50!.id],
          resolutionExperiment,
          maxModelCalls: 110,
          mnemicFlagOverrides: overrides,
        },
        deps,
      );
      overrides.decay = !enabled;
      const pair = await pending;
      expect(pair.modelCallBudget?.used).toBe(110);
      expect(pair.mnemicFlagsSnapshot.flags.decay).toBe(enabled);
      const sources = ["database-s7-message", "database-s20-message"];
      if (enabled) sources.reverse();
      const clocks = new Set<string>();
      for (const { mnemic } of pair.rows) {
        expect(mnemic.sourceEvidenceIds).toEqual(sources);
        const [trace] =
          await t.sql`select flags_snapshot, query_valid_at, candidates from retrieval_traces
        where id=${mnemic.traceId} and project_id=${mnemic.projectId}`;
        expect(trace!.flags_snapshot).toEqual(pair.mnemicFlagsSnapshot);
        const candidates = trace!.candidates;
        expect(candidates).toHaveLength(2);
        if (enabled) {
          const stable = candidates[0].salienceDecay;
          const progress = candidates[1].salienceDecay;
          expect(stable).toMatchObject({ projected: 0.9, halfLifeDays: null, weight: 0.5 });
          expect(progress).toMatchObject({ halfLifeDays: 7, weight: 0.5, asOf: stable.asOf });
          expect(progress.elapsedDays).toBeCloseTo(30, 3);
          expect(progress.projected).toBeCloseTo(0.9 * 2 ** (-30 / 7), 4);
          expect(Date.parse(progress.asOf) - Date.parse(trace!.query_valid_at)).toBeGreaterThan(
            29 * 86400000,
          );
          clocks.add(progress.asOf);
        } else for (const c of candidates) expect(c).not.toHaveProperty("salienceDecay");
      }
      expect(clocks.size).toBe(enabled ? 1 : 0);
      const id = pair.rows[0]!.mnemic.projectId;
      expect(
        await t.sql`select salience::float8,evidence_count from beliefs where project_id=${id}`,
      ).toEqual(Array(2).fill({ salience: 0.9, evidence_count: 1 }));
      return prepareSurvivalReview(pair);
    }
    const control = await execute(false);
    const variant = await execute(true);
    expect(control.pair).not.toHaveProperty("decayProfile");
    expect(scoreSurvivalPair(variant)).toMatchObject({ decayProfile: "idle-30d-v1" });
    for (const input of [
      { control, variant },
      { control: [variant], variant: [control] },
    ]) {
      expect(compareSurvivalAblation(input)).toMatchObject({
        flag: "decay",
        decayProfile: "idle-30d-v1",
        usageDelta: { totalTokens: "0" },
      });
    }
    expect(await readFeatureFlags(t.db)).toEqual(stored);
  },
);

it("compares measured reinforcement across checkpoints without changing confidence, evidence or calls", async () => {
  const stored = await readFeatureFlags(t.db);
  async function run(enabled: boolean) {
    const { models, deps } = measuredFixture();
    decisionsBySession(models);
    const overrides = { read_time_reinforcement: enabled };
    const pending = runMeasuredSurvivalPair(
      {
        ...measuredOptions,
        questionIds: [at100!.id, at50!.id],
        maxModelCalls: 209,
        mnemicFlagOverrides: overrides,
      },
      deps,
    );
    overrides.read_time_reinforcement = !enabled;
    const pair = await pending;
    const id = pair.rows[0]!.mnemic.projectId;
    expect(pair.modelCallBudget?.used).toBe(209);
    expect(pair.mnemicFlagsSnapshot.flags.read_time_reinforcement).toBe(enabled);
    expect(
      await t.sql`select reinforce_enabled, flags_snapshot from retrieval_traces where project_id=${id}`,
    ).toEqual(
      Array(2).fill({ reinforce_enabled: enabled, flags_snapshot: pair.mnemicFlagsSnapshot }),
    );
    expect(
      await t.sql`select salience::float8, confidence::float8, importance::float8, evidence_count
      from beliefs where project_id=${id}`,
    ).toEqual([
      { salience: enabled ? 1 : 0.9, confidence: 0.9, importance: 0.9, evidence_count: 1 },
    ]);
    return prepareSurvivalReview(pair);
  }
  const control = await run(false);
  const variant = await run(true);
  const counts = { questionsWithSelections: 2, versionSelections: 2, repeatVersionSelections: 1 };
  expect(compareSurvivalAblation({ control, variant })).toMatchObject({
    flag: "read_time_reinforcement",
    selectionExposure: { control: counts, variant: counts },
    usageDelta: { totalTokens: "0", estimatedCost: { currency: "USD", amount: "0.000000000000" } },
  });
  expect(await readFeatureFlags(t.db)).toEqual(stored);
});

it("keeps reinforcement off despite stored and environment flags, and applies opt-in before overflow", async () => {
  const before = await readFeatureFlags(t.db);
  vi.stubEnv("MNEMIC_READ_REINFORCE", "1");
  try {
    await t.sql`update feature_flags set flags=jsonb_set(flags,'{read_time_reinforcement}','true')`;
    const stored = await readFeatureFlags(t.db);
    expect(stored.flags.read_time_reinforcement).toBe(true);
    for (const enabled of [undefined, false, true]) {
      const { models, deps, answerModel } = setup([]);
      decisionsBySession(models);
      const pair = await runSurvivalPair(
        {
          ...measuredOptions,
          inputTokenBudget: 24,
          ...(enabled === undefined
            ? {}
            : { mnemicFlagOverrides: { read_time_reinforcement: enabled } }),
        },
        { ...deps, model: { ...answerModel, embed: () => [1, 0] } },
      );
      const { mnemic } = pair.rows[0]!;
      expect(mnemic.status).toBe("context-overflow");
      expect(answerModel.answer).not.toHaveBeenCalled();
      expect(pair.mnemicFlagsSnapshot.flags.read_time_reinforcement).toBe(enabled === true);
      expect(
        await t.sql`select salience::float8 from beliefs where project_id=${mnemic.projectId}`,
      ).toEqual([{ salience: enabled ? 0.95 : 0.9 }]);
    }
    expect(await readFeatureFlags(t.db)).toEqual(stored);
  } finally {
    vi.unstubAllEnvs();
    await t.sql`update feature_flags set flags=${JSON.stringify(before.flags)}::jsonb`;
  }
});

it("does not reinforce a stored belief when standalone Survival retrieval abstains", async () => {
  const { models, deps } = setup([]);
  decisionsBySession(models);
  const report = await runSurvivalMnemic(
    {
      inputTokenBudget: 25,
      questionIds: [at50!.id],
      mnemicFlagOverrides: {
        retrieval_keyword: false,
        retrieval_vector: false,
        retrieval_entity: false,
        read_time_reinforcement: true,
      },
    },
    deps,
  );
  const row = report.rows[0]!;
  expect(report.mnemicFlagsSnapshot.flags.read_time_reinforcement).toBe(true);
  expect(row).toMatchObject({ retrievalAbstained: true, beliefVersionIds: [] });
  expect(
    await t.sql`select salience::float8 from beliefs where project_id=${row.projectId}`,
  ).toEqual([{ salience: 0.9 }]);
});

it("compares measured read and write resolution on the same probes without persisting replayed values", async () => {
  const stored = await readFeatureFlags(t.db);
  async function execute(mode: "write" | "read") {
    const { models, deps, model } = measuredFixture();
    const generate = models.generate.getMockImplementation()!;
    const facts = new Map([
      [7, candidate({ valid_time: "2026-01-07" })],
      [25, candidate({ valid_time: "2026-01-25", value: "MySQL", assertion_intent: "CORRECT" })],
      [75, candidate({ valid_time: "2026-03-16", value: "MySQL", assertion_intent: "RETRACT" })],
    ]);
    let session = 0;
    models.generate.mockImplementation(async () => {
      const fact = facts.get(++session);
      models.output(fact ? [fact] : []);
      return generate();
    });
    const prompts: string[] = [];
    const input = {
      ...measuredOptions,
      questionIds: [at100!.id, at50!.id],
      maxModelCalls: 210,
      resolutionExperiment: mode,
    };
    const pending = runMeasuredSurvivalPair(input, {
      ...deps,
      model: {
        ...model,
        answer(messages) {
          if (messages[0]?.role === "system") prompts.push(messages[0].content);
          return model.answer();
        },
      },
    });
    input.resolutionExperiment = mode === "read" ? "write" : "read";
    const pair = await pending;
    const read = mode === "read";
    expect(pair).toMatchObject({
      resolutionProfile: "rrf-v1",
      topK: 1,
      modelCallBudget: { used: read ? 209 : 210 },
      metering: { sdkCoverage: "complete" },
      mnemicFlagsSnapshot: {
        flags: { read_time_resolution: read, read_time_reinforcement: false },
      },
    });
    expect(prompts[0]).toContain("MySQL");
    expect(prompts[0]).not.toContain("PostgreSQL");
    expect(prompts[1]).not.toMatch(/PostgreSQL|MySQL/);
    const id = pair.rows[0]!.mnemic.projectId;
    const observations =
      await t.sql`select id from observations where project_id=${id} order by recorded_at,id`;
    expect(observations).toHaveLength(3);
    const versions =
      await t.sql`select v.id,v.source_observation_id,b.current_version_id from belief_versions v join beliefs b on b.id=v.belief_id where b.project_id=${id}`;
    expect(versions).toHaveLength(read ? 1 : 2);
    const traces =
      await t.sql`select flags_snapshot,reinforce_enabled,candidates from retrieval_traces where project_id=${id} order by created_at,id`;
    expect(traces).toHaveLength(2);
    expect(traces[0]!.candidates[0].rankFusion).toMatchObject({ mode: "rrf", k: 60 });
    for (const trace of traces)
      expect(trace).toMatchObject({
        flags_snapshot: pair.mnemicFlagsSnapshot,
        reinforce_enabled: false,
      });
    if (read) {
      const anchor = versions[0]!.id;
      expect(versions[0]).toMatchObject({
        source_observation_id: observations[0]!.id,
        current_version_id: anchor,
      });
      expect(await t.sql`select id from resolution_traces where project_id=${id}`).toHaveLength(0);
      expect(pair.rows[0]!.mnemic).toMatchObject({
        beliefVersionIds: [anchor],
        sourceEvidenceIds: ["database-s7-message"],
        replay: [
          {
            anchorVersionId: anchor,
            observationId: observations[1]!.id,
            sourceEvidenceId: "database-s25-message",
          },
        ],
      });
      expect(pair.rows[1]!.mnemic).toMatchObject({ beliefVersionIds: [anchor], replay: [] });
    } else {
      expect(pair.rows[0]!.mnemic).not.toHaveProperty("replay");
      expect(pair.rows[0]!.mnemic.sourceEvidenceIds).toEqual(["database-s25-message"]);
    }
    return prepareSurvivalReview(pair);
  }
  const control = await execute("write");
  const variant = await execute("read");
  expect(compareSurvivalAblation({ control, variant })).toMatchObject({
    flag: "read_time_resolution",
    resolutionProfile: "rrf-v1",
    usageDelta: { totalTokens: "-3" },
  });
  expect(await readFeatureFlags(t.db)).toEqual(stored);
});

it("measures the saved query embedding across two ungraded Survival runs", async () => {
  const { deps } = measuredFixture();
  const control = await runMeasuredSurvivalPair(measuredOptions, deps);
  const variant = await runMeasuredSurvivalPair(
    { ...measuredOptions, mnemicFlagOverrides: { retrieval_vector: false } },
    deps,
  );
  const report = compareSurvivalAblation({
    control: prepareSurvivalReview(control),
    variant: prepareSurvivalReview(variant),
  });
  expect(report.checkpoints[0]?.jointlyGradedQuestions).toBe(0);
  expect(report).toMatchObject({
    flag: "retrieval_vector",
    usageDeltaByStage: {
      answers: {
        calls: "0",
        totalTokens: "0",
        estimatedCost: { currency: "USD", amount: "0.000000000000" },
      },
      memory: {
        calls: "-1",
        totalTokens: "-3",
        estimatedCost: { currency: "USD", amount: "-0.000003000000" },
      },
    },
    usageDelta: {
      totalTokens: "-3",
      estimatedCost: { currency: "USD", amount: "-0.000003000000" },
    },
  });
});

it("round trips measured pairs through the review and score commands without exposing answers", async () => {
  const { deps } = measuredFixture();
  const pair = await runMeasuredSurvivalPair(measuredOptions, deps);
  function offline(script: string, input: unknown) {
    return spawnSync(process.execPath, ["--import", "tsx", "scripts/" + script + ".ts"], {
      cwd: fileURLToPath(new URL("..", import.meta.url)),
      env: { DATABASE_URL: "unusable" },
      encoding: "utf8",
      input: JSON.stringify(input),
      timeout: 10000,
    });
  }
  const draft = offline("prepare-survival-review", pair);
  expect(draft.status, draft.stderr).toBe(0);
  const review = JSON.parse(draft.stdout);
  expect(review.pair.metering).toEqual(pair.metering);
  review.grades[0].outcome = "correct";
  const score = offline("evaluate-survival-pair", review);
  expect(score.status, score.stderr).toBe(0);
  expect(JSON.parse(score.stdout)).toMatchObject({
    metering: pair.metering,
    status: "insufficient-data",
  });
  expect(score.stdout).not.toMatch(/private answer|referenceAnswer|survival-offline/);
  const other = await runMeasuredSurvivalPair(
    { ...measuredOptions, questionIds: [secondAt50.id] },
    deps,
  );
  const batch = offline("evaluate-survival-batch", [review, prepareSurvivalReview(other)]);
  expect(batch.status, batch.stderr).toBe(0);
  expect(JSON.parse(batch.stdout)).toMatchObject({
    totalModelCalls: "208",
    usageTotals: {
      measuredBatches: 2,
      sdkCompleteBatches: 2,
      mnemicUsageBreakdown: {
        answers: {
          calls: "2",
          totalTokens: "18014398509481986",
          estimatedCost: { currency: "USD", amount: "0.000000000002" },
        },
        memory: {
          calls: "102",
          totalTokens: "1506",
          estimatedCost: { currency: "USD", amount: "0.002006000000" },
        },
      },
      mnemic: {
        totalTokens: "18014398509483492",
        estimatedCost: { currency: "USD", amount: "0.002006000002" },
      },
      "vector-memory": {
        totalTokens: "18014398509482190",
        estimatedCost: { currency: "USD", amount: "0.000000000308" },
      },
    },
  });
  expect(batch.stdout).not.toMatch(/private answer|referenceAnswer|survival-offline/);
  review.pair.metering.usage.mnemic.api_key = "private";
  const rejected = offline("evaluate-survival-pair", review);
  expect(rejected.status).toBe(1);
  expect(rejected.stdout).toBe("");
  expect(rejected.stderr).toBe("INVALID_MEMORY_SURVIVAL_PAIR\n");
});

it("runs the planned ten-switch matrix through measured Survival replay and matched grading", async () => {
  await withScore(t, async (rerankerProviderId, requests) => {
    const before = await readFeatureFlags(t.db);
    const plan = planMemoryAblation({
      suite: "survival",
      options: { ...measuredOptions, maxModelCalls: 120 },
    });
    const arms = [];
    for (const { settings, flag } of plan.runs) {
      const { deps, models } = measuredFixture();
      decisionsBySession(models);
      const pair = await runMeasuredSurvivalPair(
        { ...plan.options, ...settings },
        { ...deps, rerankerProviderId },
      );
      const snapshot = pair.mnemicFlagsSnapshot;
      expect(snapshot.flags).toEqual({
        ...settings.mnemicFlagOverrides,
        read_time_resolution: flag === "read_time_resolution",
      });
      expect(
        await t.sql`select flags_snapshot from retrieval_traces where id=${pair.rows[0]!.mnemic.traceId}`,
      ).toEqual([{ flags_snapshot: snapshot }]);
      const draft = prepareSurvivalReview(pair);
      for (const grade of draft.grades) Object.assign(grade, { outcome: "incorrect" });
      arms.push(draft);
    }
    const report = await compareSurvivalProfiles(arms);
    expect(report.missingFlags).toEqual([]);
    expect(report.unsupportedFlags).toEqual([]);
    expect(report.groups.map((group) => group.variants.length)).toEqual([7, 3]);
    expect(report.checkpoints).toMatchObject([
      { checkpoint: 50, jointlyGradedQuestions: 1 },
      { checkpoint: 100, jointlyGradedQuestions: 0 },
      { checkpoint: 500, jointlyGradedQuestions: 0 },
    ]);
    expect(requests).toHaveLength(1);
    expect(await readFeatureFlags(t.db)).toEqual(before);
  });
}, 60000);
