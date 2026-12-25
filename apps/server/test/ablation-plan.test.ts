import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { DEFAULT_FEATURE_FLAGS, FeatureFlagsSchema } from "@mnemic/shared/flags";
import { planMemoryAblation } from "../scripts/ablation-plan.js";
import { planMemoryBenchmark } from "../scripts/benchmark-preflight.js";
import { planSurvivalRun } from "../scripts/survival-preflight.js";

const options = {
  inputTokenBudget: 4096,
  generationModel: "answer",
  extractionModel: "extract",
  embeddingModel: "embed",
  seed: 12,
  topK: 3,
  maxModelCalls: 25000,
};
const benchmark = {
  ...options,
  windowSessionCount: 1,
  candidateLimit: 5,
  mem0ExtractionModel: "facts",
  mem0ClassificationModel: "classify",
};

it.each(["benchmark", "survival"] as const)(
  "prepares both controls and one valid %s comparison per switch",
  (suite) => {
    const input = { suite, options: suite === "benchmark" ? benchmark : options };
    const plan = planMemoryAblation(input);
    expect(plan).toMatchObject({
      suite,
      projectCount: 20,
      questionCount: suite === "benchmark" ? 100 : 180,
      options: input.options,
      maxModelCallsTotal: "300000",
    });
    expect(plan.runs.map((run) => run.flag)).toEqual([
      null,
      "retrieval_vector",
      "retrieval_keyword",
      "retrieval_entity",
      "retrieval_time",
      "memory_gate",
      "authority_resolution",
      "read_time_reinforcement",
      null,
      "decay",
      "reranker",
      "read_time_resolution",
    ]);
    const preflight = suite === "benchmark" ? planMemoryBenchmark : planSurvivalRun;
    for (const [index, run] of plan.runs.entries()) {
      expect(run.profile).toBe(index < 8 ? "default" : "rrf-v1");
      expect(run.settings.resolutionExperiment).toBe(
        index < 8 ? undefined : run.flag === "read_time_resolution" ? "read" : "write",
      );
      const effective = FeatureFlagsSchema.parse({
        ...run.settings.mnemicFlagOverrides,
        read_time_resolution: run.settings.resolutionExperiment === "read",
      });
      expect(effective).toEqual(
        run.flag
          ? { ...DEFAULT_FEATURE_FLAGS, [run.flag]: !DEFAULT_FEATURE_FLAGS[run.flag] }
          : DEFAULT_FEATURE_FLAGS,
      );
      const result = preflight({ options: { ...plan.options, ...run.settings } });
      expect(result.questionCount).toBe(plan.questionCount);
      expect(result.calls.mnemic.maxRerankCalls).toBe(
        run.flag === "reranker" ? plan.questionCount : undefined,
      );
    }
  },
);

it("holds custom retrieval and write controls fixed across profiles, including a reversed comparison", () => {
  const input = {
    suite: "survival",
    options: {
      ...options,
      questionIds: ["database-at-50-current-choice"],
      maxModelCalls: Number.MAX_SAFE_INTEGER,
    },
    control: { memory_gate: false, retrieval_time: true },
  };
  const plan = planMemoryAblation(input);
  input.control.memory_gate = true;
  input.options.questionIds.length = 0;
  expect(plan.maxModelCallsTotal).toBe("108086391056891892");
  expect(plan.options.questionIds).toEqual(["database-at-50-current-choice"]);
  expect(plan.questionCount).toBe(1);
  for (const run of plan.runs) {
    expect(run.settings.mnemicFlagOverrides.memory_gate).toBe(run.flag === "memory_gate");
    expect(run.settings.mnemicFlagOverrides.retrieval_time).toBe(run.flag !== "retrieval_time");
  }
});

it.each([
  { suite: "other" },
  { suite: "benchmark" },
  { options: { ...options, maxModelCalls: undefined } },
  { options: { ...options, maxModelCalls: 0 } },
  { options: { ...options, questionIds: ["database-before-correction"] } },
  { options: { ...options, mnemicFlagOverrides: { memory_gate: false } } },
  { options: { ...options, resolutionExperiment: "write" } },
  { control: { retrieval_vector: "false" } },
  { control: { read_time_resolution: false } },
  { control: { read_time_reinforcement: true } },
  { control: { decay: true } },
  { control: { reranker: true } },
  { rerankerProviderId: "private" },
])("rejects an invalid or ambiguous plan %#", (patch) => {
  expect(() => planMemoryAblation({ suite: "survival", options, ...patch })).toThrow();
});

function cli(input: unknown, args: string[] = []) {
  return spawnSync(
    process.execPath,
    ["--import", "tsx", "scripts/plan-memory-ablation.ts", ...args],
    {
      cwd: fileURLToPath(new URL("..", import.meta.url)),
      encoding: "utf8",
      input: JSON.stringify(input),
      env: {
        ...process.env,
        DATABASE_URL: "unreachable",
        DEEPSEEK_API_KEY: "",
        DASHSCOPE_API_KEY: "",
      },
    },
  );
}

it("produces the same offline plan and fails without partial output or raw input", () => {
  const input = {
    suite: "benchmark",
    options: { ...benchmark, questionIds: ["database-before-correction"] },
  };
  const result = cli(input);
  expect(result.status).toBe(0);
  expect(result.stdout).toBe(JSON.stringify(planMemoryAblation(input)) + "\n");
  expect(result.stderr).toBe("");
  for (const bad of [cli({ ...input, secret: "private" }), cli(input, ["--run"])]) {
    expect(bad.status).toBe(1);
    expect(bad.stdout).toBe("");
    expect(bad.stderr).toBe("INVALID_MEMORY_ABLATION_PLAN\n");
  }
});
