import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { readFeatureFlags, updateFeatureFlags } from "../src/flags/repository.js";
import { prepareSurvivalReview, scoreSurvivalPair } from "../scripts/survival-pair-scoring.js";
import { planSurvivalRun } from "../scripts/survival-preflight.js";
import { runSurvivalPair } from "../scripts/survival-pair.js";
import { runSurvivalMnemic } from "../scripts/survival-mnemic.js";
import { buildMemorySurvivalDataset } from "../scripts/memory-survival-dataset.js";
import { createProvider } from "../src/providers/repository.js";
import { setupTestDb, type TestDb } from "./db-helper.js";
import { durableModels, candidate } from "./fixtures/durable-models.js";
import { TEST_MASTER_KEY } from "./test-keys.js";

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

it.each([{ seed: 1.5 }, { maxModelCalls: 1.5 }])(
  "rejects invalid pair metadata before database writes or model calls (%j)",
  async (invalid) => {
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
  },
);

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
