import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { planSurvivalRun } from "../scripts/survival-preflight.js";

const options = {
  generationModel: "offline-chat",
  extractionModel: "offline-extraction",
  embeddingModel: "offline-embedding",
  inputTokenBudget: 500,
  topK: 3,
  seed: 42,
};

it("counts the full dataset without replaying each checkpoint independently", () => {
  const plan = planSurvivalRun({ options });
  expect(plan).toMatchObject({
    schemaVersion: 1,
    datasetId: "mnemic-survival-v1",
    questionCount: 180,
    projectCount: 20,
    checkpoints: [
      { checkpoint: 50, questionCount: 60 },
      { checkpoint: 100, questionCount: 60 },
      { checkpoint: 500, questionCount: 60 },
    ],
    calls: {
      mnemic: { extractionFirstAttempts: 10000, queryEmbeddingsIfEnabled: 180, maxAnswers: 180 },
      vectorMemory: { sessionEmbeddings: 10000, queryEmbeddings: 180, maxAnswers: 180 },
    },
    nominalEstimateUsd: null,
  });
  expect(plan.projects).toHaveLength(20);
});

it("uses each project's longest selected prefix and estimates the counted calls exactly", () => {
  const questionIds = [
    "package-manager-at-50-current-choice",
    "database-at-100-current-choice",
    "database-at-50-current-choice",
  ];
  const plan = planSurvivalRun({
    options: { ...options, questionIds },
    unitCostMicroUsd: { extraction: 200, embedding: 10, answer: 300 },
  });
  expect(plan).toMatchObject({
    questionCount: 3,
    projectCount: 2,
    checkpoints: [
      { checkpoint: 50, questionCount: 2 },
      { checkpoint: 100, questionCount: 1 },
      { checkpoint: 500, questionCount: 0 },
    ],
    projects: [
      {
        projectId: "database",
        stopAfterSessionId: "database-s100",
        sessionCount: 100,
        messageCount: 100,
      },
      {
        projectId: "package-manager",
        stopAfterSessionId: "package-manager-s50",
        sessionCount: 50,
        messageCount: 50,
      },
    ],
    calls: {
      mnemic: { extractionFirstAttempts: 150, queryEmbeddingsIfEnabled: 3, maxAnswers: 3 },
      vectorMemory: { sessionEmbeddings: 150, queryEmbeddings: 3, maxAnswers: 3 },
    },
    nominalEstimateUsd: { mnemic: "0.030930", vectorMemory: "0.002430", total: "0.033360" },
  });
  expect(
    planSurvivalRun({ options, unitCostMicroUsd: { extraction: 0, embedding: 0, answer: 0 } })
      .nominalEstimateUsd?.total,
  ).toBe("0.000000");
});

it.each([{ read_time_reinforcement: true }, { retrieval_time: true }, { retrieval_time: false }])(
  "plans %j without adding calls or changing prices",
  (overrides) => {
    const unitCostMicroUsd = { extraction: 2, embedding: 3, answer: 5 };
    const control = planSurvivalRun({ options, unitCostMicroUsd });
    const variant = planSurvivalRun({
      options: { ...options, mnemicFlagOverrides: overrides },
      unitCostMicroUsd,
    });
    expect(variant).toEqual({
      ...control,
      options: { ...options, mnemicFlagOverrides: overrides },
    });
  },
);

it.each(["read", "write"])(
  "plans Score calls and exact nominal cost for %s RRF",
  (resolutionExperiment) => {
    const request = {
      ...options,
      resolutionExperiment,
      maxModelCalls: 30000,
      mnemicFlagOverrides: { reranker: true },
    };
    const costs = { extraction: 2, embedding: 3, answer: 5 };
    const unpriced = planSurvivalRun({ options: request });
    expect(unpriced.calls.mnemic).toMatchObject({ maxRerankCalls: 180 });
    expect(unpriced.nominalEstimateUsd).toBeNull();
    expect(() => planSurvivalRun({ options: request, unitCostMicroUsd: costs })).toThrow();
    const priced = planSurvivalRun({
      options: request,
      unitCostMicroUsd: { ...costs, reranker: 7 },
    });
    expect(priced.nominalEstimateUsd).toEqual({
      mnemic: "0.022700",
      vectorMemory: "0.031440",
      total: "0.054140",
    });
    const off = planSurvivalRun({
      options: { ...request, mnemicFlagOverrides: { reranker: false } },
      unitCostMicroUsd: { ...costs, reranker: 7 },
    });
    expect(off.calls.mnemic).not.toHaveProperty("maxRerankCalls");
    expect(off.nominalEstimateUsd?.total).toBe("0.052880");
  },
);

it.each(["write", "read"])("plans a matched %s RRF decay comparison", (resolutionExperiment) => {
  const run = (decay: boolean) =>
    planSurvivalRun({
      options: { ...options, resolutionExperiment, mnemicFlagOverrides: { decay } },
    });
  expect(run(true)).toMatchObject({
    decayProfile: "idle-30d-v1",
    options: { mnemicFlagOverrides: { decay: true } },
    calls: run(false).calls,
  });
  expect(run(false)).not.toHaveProperty("decayProfile");
});

it.each([
  { ...options, mnemicFlagOverrides: { decay: true } },
  { ...options, resolutionExperiment: "write", mnemicFlagOverrides: { decay: "true" } },
  {
    ...options,
    resolutionExperiment: "read",
    mnemicFlagOverrides: { decay: true, read_time_reinforcement: true },
  },
  { ...options, questionIds: ["unknown"] },
  { ...options, questionIds: ["database-at-50-current-choice", "database-at-50-current-choice"] },
  { ...options, questionIds: [] },
  { ...options, topK: 0 },
  { ...options, mnemicFlagOverrides: { read_time_reinforcement: "true" } },
  { ...options, mnemicFlagOverrides: { read_time_resolution: true } },
  { ...options, mnemicFlagOverrides: { reranker: true } },
  { ...options, resolutionExperiment: "write", mnemicFlagOverrides: { reranker: true } },
  { ...options, maxModelCalls: 500, mnemicFlagOverrides: { reranker: true } },
  {
    ...options,
    maxModelCalls: 500,
    resolutionExperiment: "write",
    rerankerProviderId: "private",
    mnemicFlagOverrides: { reranker: true },
  },
  { ...options, mnemicFlagOverrides: { retrieval_keyword: "false" } },
  { ...options, mnemicFlagOverrides: { retrieval_time: "true" } },
])("rejects a run plan the paired runner cannot execute (%j)", (invalid) => {
  expect(() => planSurvivalRun({ options: invalid })).toThrow();
});

it("excludes a disabled Mnemic query route from the estimate and retains vector baseline costs", () => {
  const plan = planSurvivalRun({
    options: {
      ...options,
      questionIds: ["database-at-50-current-choice"],
      mnemicFlagOverrides: { retrieval_vector: false },
    },
    unitCostMicroUsd: { extraction: 2, embedding: 3, answer: 5 },
  });
  expect(plan.options.mnemicFlagOverrides).toEqual({ retrieval_vector: false });
  expect(plan.nominalEstimateUsd).toEqual({
    mnemic: "0.000105",
    vectorMemory: "0.000158",
    total: "0.000263",
  });
});

it("rejects invalid pricing assumptions", () => {
  expect(() =>
    planSurvivalRun({ options, unitCostMicroUsd: { extraction: -1, embedding: 0, answer: 0 } }),
  ).toThrow();
});

it("plans from stdin and hides invalid inputs in diagnostics", () => {
  const cwd = fileURLToPath(new URL("..", import.meta.url));
  const run = (input: string) =>
    spawnSync(process.execPath, ["--import", "tsx", "scripts/plan-survival-run.ts"], {
      cwd,
      encoding: "utf8",
      input,
      timeout: 10_000,
    });
  const valid = run(
    JSON.stringify({ options: { ...options, questionIds: ["database-at-50-current-choice"] } }),
  );
  expect(valid.status).toBe(0);
  expect(JSON.parse(valid.stdout)).toMatchObject({ questionCount: 1 });
  const invalid = run("private-input");
  expect(invalid.status).toBe(1);
  expect(invalid.stdout).toBe("");
  expect(invalid.stderr).toBe("INVALID_MEMORY_SURVIVAL_PLAN\n");
});
