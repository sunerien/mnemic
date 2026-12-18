import { expect, it } from "vitest";
import { planMemoryBenchmark } from "../scripts/benchmark-preflight.js";

const options = {
  generationModel: "offline-answer",
  embeddingModel: "offline-embedding",
  extractionModel: "offline-extraction",
  mem0ExtractionModel: "offline-facts",
  mem0ClassificationModel: "offline-classify",
  inputTokenBudget: 4096,
  windowSessionCount: 1,
  topK: 3,
  candidateLimit: 5,
  seed: 12,
};

it("separates required work from conditional calls across all six methods", () => {
  const plan = planMemoryBenchmark({ options: { ...options, maxModelCalls: 1040 } });
  expect(plan).toMatchObject({
    schemaVersion: 1,
    datasetId: "mnemic-synthetic-v1",
    projectCount: 20,
    questionCount: 100,
    sessionCount: 80,
    messageCount: 80,
    calls: {
      mnemic: {
        extractionFirstAttempts: 80,
        queryEmbeddingsIfEnabled: 100,
        indexEmbeddings: null,
        maxAnswers: 100,
      },
      "no-memory": { maxAnswers: 100 },
      "sliding-window": { maxAnswers: 100 },
      "full-context": { maxAnswers: 100 },
      "vector-memory": { queryEmbeddings: 100, sessionEmbeddings: 80, maxAnswers: 100 },
      "mem0-style": {
        extractions: 80,
        perFact: { embeddings: 1, classifications: 1 },
        maxQueryEmbeddings: 100,
        maxAnswers: 100,
      },
    },
    budget: {
      limit: 1040,
      minimum: { calls: 340, shortfall: 0 },
      allFitNoFacts: { calls: 1040, shortfall: 0 },
      allFitOneAddPerSession: { calls: 1300, shortfall: 260 },
    },
  });
  expect(plan.projects).toHaveLength(20);
});

it("uses each latest cutoff even when an earlier probe follows deletion in dataset order", () => {
  const questionIds = [
    "package-manager-before-correction",
    "database-unrecorded",
    "database-after-deletion",
    "database-after-correction",
  ];
  const plan = planMemoryBenchmark({ options: { ...options, questionIds, maxModelCalls: 21 } });
  expect(plan.projects).toEqual([
    {
      projectId: "database",
      questionIds: ["database-after-correction", "database-after-deletion", "database-unrecorded"],
      stopAfterSessionId: "database-deletion",
      sessionCount: 4,
      messageCount: 4,
    },
    {
      projectId: "package-manager",
      questionIds: ["package-manager-before-correction"],
      stopAfterSessionId: "package-manager-proposal",
      sessionCount: 2,
      messageCount: 2,
    },
  ]);
  expect(plan.budget).toEqual({
    limit: 21,
    minimum: { calls: 22, shortfall: 1 },
    allFitNoFacts: { calls: 50, shortfall: 29 },
    allFitOneAddPerSession: { calls: 66, shortfall: 45 },
  });
});

it.each(["write", "read"])("keeps baseline embeddings with the native route off (%s)", (mode) => {
  const request = {
    ...options,
    questionIds: ["database-unrecorded"],
    resolutionExperiment: mode,
    mnemicFlagOverrides: { retrieval_vector: false },
  };
  const plan = planMemoryBenchmark({ options: request });
  expect(plan.options).toEqual(request);
  expect(plan.projects[0]?.stopAfterSessionId).toBe("database-correction");
  expect(plan.calls.mnemic.queryEmbeddingsIfEnabled).toBe(0);
  expect(plan.calls["vector-memory"]).toEqual({
    sessionEmbeddings: 3,
    queryEmbeddings: 1,
    maxAnswers: 1,
  });
  expect(plan.budget).toEqual({
    limit: null,
    minimum: { calls: 10, shortfall: null },
    allFitNoFacts: { calls: 16, shortfall: null },
    allFitOneAddPerSession: { calls: 23, shortfall: null },
  });
});

it.each([
  { questionIds: [] },
  { questionIds: ["database-historical", "unknown"] },
  { questionIds: ["database-historical", "database-historical"] },
  { topK: 0 },
  { candidateLimit: 0 },
  { windowSessionCount: 0 },
  { inputTokenBudget: 0 },
  { maxModelCalls: Number.MAX_SAFE_INTEGER + 1 },
  { mem0ClassificationModel: " " },
  { resolutionExperiment: "other" },
  { resolutionExperiment: "read", mnemicFlagOverrides: { read_time_reinforcement: true } },
  { resolutionExperiment: "write", mnemicFlagOverrides: { read_time_reinforcement: true } },
  { mnemicFlagOverrides: { retrieval_vector: "false" } },
  { mnemicFlagOverrides: { reranker: true } },
  { unknown: 1 },
])("rejects unsupported suite settings (%j)", (invalid) => {
  expect(() => planMemoryBenchmark({ options: { ...options, ...invalid } })).toThrow();
});
