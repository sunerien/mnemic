import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { planMemoryBenchmark } from "../scripts/benchmark-preflight.js";
import { writeBudgetTokenizerFixture } from "./fixtures/budget-tokenizer.js";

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

it.each(["write", "read"])("plans decay against the same %s RRF budget", (resolutionExperiment) => {
  const plan = (decay: boolean) =>
    planMemoryBenchmark({
      options: { ...options, resolutionExperiment, mnemicFlagOverrides: { decay } },
    });
  const control = plan(false);
  expect(control).not.toHaveProperty("decayProfile");
  expect(plan(true)).toMatchObject({
    decayProfile: "idle-30d-v1",
    options: { mnemicFlagOverrides: { decay: true } },
    questionCount: 100,
    calls: control.calls,
    budget: control.budget,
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

it.each(["write", "read"])(
  "bounds opt-in Score requests for %s without assuming hits",
  (resolutionExperiment) => {
    const base = { ...options, resolutionExperiment, maxModelCalls: 1400 };
    const control = planMemoryBenchmark({ options: base });
    const enabled = planMemoryBenchmark({
      options: { ...base, mnemicFlagOverrides: { reranker: true } },
    });
    expect(enabled.calls.mnemic).toEqual({ ...control.calls.mnemic, maxRerankCalls: 100 });
    expect(enabled.budget).toEqual(control.budget);
  },
);

it.each([
  { resolutionExperiment: "write", mnemicFlagOverrides: { reranker: true } },
  { maxModelCalls: 100, mnemicFlagOverrides: { reranker: true } },
  { resolutionExperiment: "read", maxModelCalls: 100, rerankerProviderId: "private" },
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
  { mnemicFlagOverrides: { decay: true } },
  { resolutionExperiment: "write", mnemicFlagOverrides: { decay: "true" } },
  {
    resolutionExperiment: "read",
    mnemicFlagOverrides: { decay: true, read_time_reinforcement: true },
  },
  { unknown: 1 },
])("rejects unsupported suite settings (%j)", (invalid) => {
  expect(() => planMemoryBenchmark({ options: { ...options, ...invalid } })).toThrow();
});

function planFromStdin(input: string | Buffer, args: string[] = [], tokenizer?: string) {
  return spawnSync(
    process.execPath,
    ["--import", "tsx", "scripts/plan-memory-benchmark.ts", ...args],
    {
      cwd: fileURLToPath(new URL("..", import.meta.url)),
      env: {
        DATABASE_URL: "unusable",
        MNEMIC_MASTER_KEY: "unusable",
        MNEMIC_EVAL_TOKENIZER_JSON: tokenizer,
      },
      encoding: "utf8",
      input,
      timeout: 10_000,
    },
  );
}

it("returns an offline JSON plan even when the limit cannot cover the minimum", () => {
  const result = planFromStdin(
    JSON.stringify({
      options: { ...options, questionIds: ["database-before-correction"], maxModelCalls: 6 },
    }),
  );
  expect(result.status).toBe(0);
  expect(result.stderr).toBe("");
  expect(JSON.parse(result.stdout)).toMatchObject({
    questionCount: 1,
    budget: {
      minimum: { calls: 7, shortfall: 1 },
      allFitNoFacts: { calls: 14, shortfall: 8 },
      allFitOneAddPerSession: { calls: 19, shortfall: 13 },
    },
  });
  expect(result.stdout).not.toMatch(/PostgreSQL|unusable|What choice/);
});

it.each([
  JSON.stringify({ options, private: "do-not-print" }),
  JSON.stringify({ options: { ...options, questionIds: ["private-question"] } }),
  '{"options":"do-not-print"',
  Buffer.from([0xff]),
])("rejects invalid input with a fixed diagnostic and no partial output (%#)", (input) => {
  const result = planFromStdin(input);
  expect(result.status).toBe(1);
  expect(result.stdout).toBe("");
  expect(result.stderr).toBe("INVALID_MEMORY_BENCHMARK_PLAN\n");
});

describe("eval:benchmark-plan --split-context", () => {
  let dir: string;
  let binding: string;
  const split = ["--split-context"];
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "mnemic-plan-"));
    binding = JSON.stringify({
      ...writeBudgetTokenizerFixture(dir),
      modelId: options.generationModel,
      perMessageTokens: 3,
      replyTokens: 2,
    });
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it("partitions in dataset order and accounts for duplicated project prefixes under one limit", () => {
    const request = {
      options: {
        ...options,
        questionIds: [
          "database-unrecorded",
          "database-after-deletion",
          "database-after-correction",
          "database-before-correction",
        ],
        inputTokenBudget: 99,
        maxModelCalls: 20,
      },
    };
    const result = planFromStdin(JSON.stringify(request), split, binding);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout).not.toMatch(
      /tokenizer\.json|mnemic-plan-|PostgreSQL|What choice|unusable/,
    );
    const { fullContext, ...original } = JSON.parse(result.stdout);
    expect(original).toEqual(planMemoryBenchmark(request));
    // WordPiece gives one token per word and role, plus three per message and two per reply.
    expect(fullContext).toEqual({
      tokenCounter: {
        algorithm: "role-content-v1",
        tokenizerSha256: createHash("sha256")
          .update(readFileSync(join(dir, "tokenizer.json")))
          .digest("hex"),
        tokenizerConfigSha256: createHash("sha256").update("{}").digest("hex"),
        perMessageTokens: 3,
        replyTokens: 2,
      },
      prompts: [
        { questionId: "database-before-correction", inputTokens: 76 },
        { questionId: "database-after-correction", inputTokens: 104 },
        { questionId: "database-after-deletion", inputTokens: 127 },
        { questionId: "database-unrecorded", inputTokens: 99 },
      ],
      fit: { questionIds: ["database-before-correction", "database-unrecorded"], minimumCalls: 11 },
      overflow: {
        questionIds: ["database-after-correction", "database-after-deletion"],
        minimumCalls: 14,
      },
      splitMinimum: { calls: 25, additionalCalls: 9, shortfall: 5 },
      comparisonRisks: [
        {
          questionId: "database-after-correction",
          method: "vector-memory",
          overflow: "certain",
          minInputTokens: 104,
          maxInputTokens: 104,
        },
        {
          questionId: "database-after-deletion",
          method: "vector-memory",
          overflow: "ranking-dependent",
          minInputTokens: 99,
          maxInputTokens: 110,
        },
      ],
    });
  });

  it.each([
    [4096, "fit", "overflow"],
    [1, "overflow", "fit"],
  ] as const)(
    "plans all 100 questions at budget %i without an empty second run",
    (inputTokenBudget, populated, empty) => {
      const result = planFromStdin(
        JSON.stringify({ options: { ...options, inputTokenBudget } }),
        split,
        binding,
      );
      expect(result.status, result.stderr).toBe(0);
      const { fullContext, projects } = JSON.parse(result.stdout);
      expect(fullContext.prompts).toHaveLength(100);
      expect(fullContext[populated]).toEqual({
        questionIds: projects.flatMap((p: { questionIds: string[] }) => p.questionIds),
        minimumCalls: 340,
      });
      expect(fullContext[empty]).toBeNull();
      expect(fullContext.splitMinimum).toEqual({ calls: 340, additionalCalls: 0, shortfall: null });
    },
  );

  it("does not charge for shared history when the two groups use disjoint projects", () => {
    const questionIds = ["database-unrecorded", "package-manager-before-correction"];
    const result = planFromStdin(
      JSON.stringify({
        options: { ...options, questionIds, inputTokenBudget: 98, maxModelCalls: 17 },
      }),
      split,
      binding,
    );
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout).fullContext).toMatchObject({
      fit: { questionIds: [questionIds[1]], minimumCalls: 7 },
      overflow: { questionIds: [questionIds[0]], minimumCalls: 10 },
      splitMinimum: { calls: 17, additionalCalls: 0, shortfall: 0 },
    });
  });

  function risks(
    questionId: string,
    inputTokenBudget: number,
    topK: number,
    windowSessionCount = 1,
  ) {
    const result = planFromStdin(
      JSON.stringify({
        options: {
          ...options,
          questionIds: [questionId],
          inputTokenBudget,
          topK,
          windowSessionCount,
        },
      }),
      split,
      binding,
    );
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).toBe("");
    return JSON.parse(result.stdout).fullContext.comparisonRisks;
  }

  // Deletion probe: 33 fixed tokens + session costs 17, 23, 28, 26 in source order.
  // Two selected sessions cost 40..54. A prompt at the limit can still be graded.
  it.each([
    [72, "certain"],
    [73, "ranking-dependent"],
    [86, "ranking-dependent"],
    [87, null],
    [127, null],
  ] as const)("checks both ends of the top-2 selection at %i tokens", (budget, overflow) => {
    const questionId = "database-after-deletion";
    expect(risks(questionId, budget, 2)).toEqual(
      overflow
        ? [
            {
              questionId,
              method: "vector-memory",
              overflow,
              minInputTokens: 73,
              maxInputTokens: 87,
            },
          ]
        : [],
    );
  });

  it("reports all three independent failures and excludes future sessions even with oversized limits", () => {
    const questionId = "database-before-correction";
    expect(risks(questionId, 35, 10, 10)).toEqual([
      {
        questionId,
        method: "no-memory",
        overflow: "certain",
        minInputTokens: 36,
        maxInputTokens: 36,
      },
      {
        questionId,
        method: "sliding-window",
        overflow: "certain",
        minInputTokens: 76,
        maxInputTokens: 76,
      },
      {
        questionId,
        method: "vector-memory",
        overflow: "certain",
        minInputTokens: 76,
        maxInputTokens: 76,
      },
    ]);
  });

  it("uses the last two visible sessions for the window even when all vector choices fit", () => {
    const questionId = "database-after-correction";
    expect(risks(questionId, 86, 1, 2)).toEqual([
      {
        questionId,
        method: "sliding-window",
        overflow: "certain",
        minInputTokens: 87,
        maxInputTokens: 87,
      },
    ]);
    expect(risks(questionId, 87, 1, 2)).toEqual([]);
  });

  it("allows the no-memory prompt to fit exactly without treating the question as comparable", () => {
    const questionId = "database-before-correction";
    expect(risks(questionId, 36, 1)).toEqual([
      {
        questionId,
        method: "sliding-window",
        overflow: "certain",
        minInputTokens: 59,
        maxInputTokens: 59,
      },
      {
        questionId,
        method: "vector-memory",
        overflow: "certain",
        minInputTokens: 53,
        maxInputTokens: 59,
      },
    ]);
  });

  it("keeps default plans independent of tokenizer settings", () => {
    const result = planFromStdin(JSON.stringify({ options }), [], "unusable");
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual(planMemoryBenchmark({ options }));
  });

  it.each([
    ["missing", split],
    ["mismatch", split],
    ["unreadable", split],
    ["duplicate", [...split, ...split]],
    ["typo", ["--split-contents"]],
  ] as const)("fails without a partial plan or private diagnostics on %s", (problem, args) => {
    const token =
      problem === "missing"
        ? undefined
        : JSON.stringify({
            ...JSON.parse(binding),
            ...(problem === "mismatch" ? { modelId: "unusable" } : {}),
            ...(problem === "unreadable" ? { tokenizerFile: join(dir, "does-not-exist") } : {}),
          });
    const result = planFromStdin(JSON.stringify({ options }), [...args], token);
    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe("INVALID_MEMORY_BENCHMARK_PLAN\n");
  });
});
