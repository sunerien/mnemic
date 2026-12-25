import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import type { FeatureFlags } from "@mnemic/shared/flags";
import { compareSurvivalMatrix, compareSurvivalProfiles } from "../scripts/survival-matrix.js";
import { projects, submission, uuid } from "./fixtures/survival-submission.js";
import { compareSurvivalAblation } from "../scripts/survival-ablation.js";
import { scoreSurvivalBatch } from "../scripts/survival-batch.js";
import { scoreSurvivalPair } from "../scripts/survival-pair-scoring.js";

const scoreProfile = { providerId: uuid(900000), revision: 2, model: "Qwen/Qwen3-Reranker-0.6B" };

function run(n: number, rrf: boolean, flag?: keyof FeatureFlags, count = 1) {
  return projects.slice(0, count).map((_, index) => {
    const draft = submission(index);
    const { pair } = draft;
    const { flags } = pair.mnemicFlagsSnapshot;
    if (flag) flags[flag] = !flags[flag];
    pair.mnemicFlagsSnapshot.revision = n;
    if (rrf) Object.assign(pair, { resolutionProfile: "rrf-v1" });
    if (flag === "decay") Object.assign(pair, { decayProfile: "idle-30d-v1" });
    if (flag === "reranker") Object.assign(pair, { rerankerProfile: { ...scoreProfile } });
    const base = 10000 * n + 100 * index;
    for (const [i, { mnemic }] of pair.rows.entries()) {
      mnemic.projectId = uuid(base);
      mnemic.traceId = uuid(base + i + 1);
      Object.assign(mnemic, { retrievalAbstained: true });
      if (flags.read_time_resolution) Object.assign(mnemic, { replay: [] });
    }
    return draft;
  });
}

it("checks Score calls in each original budget, including overflow, before combining projects", async () => {
  const scored = run(3, true, "reranker", 2);
  const a = scored[0]!;
  Object.assign(a.pair.rows[0]!.mnemic, {
    retrievalAbstained: false,
    beliefVersionIds: [uuid(700000)],
    sourceEvidenceIds: ["database-s7-message"],
  });
  // 500 extractions + 500 session embeddings + 9 queries + 18 answers + 1 Score.
  a.pair.modelCallBudget.used = 1028;
  expect(scoreSurvivalPair(a)).toMatchObject({ rerankerProfile: scoreProfile, rerankCalls: 1 });
  expect(scoreSurvivalBatch(scored)).toMatchObject({
    rerankerProfile: scoreProfile,
    rerankCalls: 1,
    totalModelCalls: "2129",
  });
  const control = run(2, true, undefined, 2);
  const matrix = await compareSurvivalMatrix([control, scored]);
  expect(matrix.variants[0]).toMatchObject({
    flag: "reranker",
    rerankerProfile: scoreProfile,
    rerankCalls: 1,
  });
  a.pair.modelCallBudget.used--;
  expect(() => scoreSurvivalBatch(scored)).toThrow("INCONSISTENT_SURVIVAL_METERING");
  await expect(compareSurvivalMatrix([control, scored])).rejects.toThrow(
    "INCONSISTENT_SURVIVAL_METERING",
  );
  Object.assign(a.pair.rows[0]!.mnemic, { status: "context-overflow", inputTokens: 51 });
  Reflect.deleteProperty(a.pair.rows[0]!.mnemic, "answer");
  a.grades.shift();
  expect(scoreSurvivalBatch(scored)).toMatchObject({ rerankCalls: 1 });
  a.pair.modelCallBudget.used--;
  expect(() => scoreSurvivalPair(a)).toThrow("INCONSISTENT_SURVIVAL_METERING");
});

it.each([
  "missing budget",
  "unknown model",
  "extra credential",
  "no profile",
  "disabled",
  "no RRF",
])("rejects a malformed Score arm with %s", (kind) => {
  const scored = run(1, true, "reranker");
  const pair = scored[0]!.pair;
  if (kind === "missing budget") Reflect.deleteProperty(pair, "modelCallBudget");
  if (kind === "unknown model")
    Object.assign(pair, { rerankerProfile: { ...scoreProfile, model: "unknown" } });
  if (kind === "extra credential")
    Object.assign(pair, { rerankerProfile: { ...scoreProfile, key: "PRIVATE" } });
  if (kind === "no profile") Reflect.deleteProperty(pair, "rerankerProfile");
  if (kind === "disabled") pair.mnemicFlagsSnapshot.flags.reranker = false;
  if (kind === "no RRF") Reflect.deleteProperty(pair, "resolutionProfile");
  expect(() => scoreSurvivalPair(scored[0])).toThrow();
  expect(() => scoreSurvivalBatch(scored)).toThrow();
});

it("keeps one Score configuration across batches and matched non-Score variants", async () => {
  const control = run(1, true, "reranker", 2);
  const variant = run(2, true, "reranker", 2);
  for (const { pair } of variant) pair.mnemicFlagsSnapshot.flags.memory_gate = false;
  expect(compareSurvivalAblation({ control, variant }).flag).toBe("memory_gate");
  Object.assign(variant[0]!.pair, { rerankerProfile: { ...scoreProfile, revision: 3 } });
  expect(() => scoreSurvivalBatch(variant)).toThrow("MISMATCHED_SURVIVAL_BATCH_SETTINGS");
  Object.assign(variant[1]!.pair, { rerankerProfile: { ...scoreProfile, revision: 3 } });
  expect(() => compareSurvivalAblation({ control: control[0], variant: variant[0] })).toThrow(
    "MISMATCHED_SURVIVAL_ABLATION_RUNS",
  );
  await expect(compareSurvivalMatrix([control, variant])).rejects.toThrow(
    "MISMATCHED_SURVIVAL_ABLATION_RUNS",
  );
});

function runs() {
  return {
    baseline: run(1, false)[0]!,
    boost: run(2, false, "read_time_reinforcement")[0]!,
    write: run(3, true)[0]!,
    read: run(4, true, "read_time_resolution")[0]!,
  };
}

it("uses one eligible set across profiles but computes each effect against its own control", async () => {
  const { baseline, boost, write, read } = runs();
  const [a, b, c] = projects[0]!.questions;
  // Only A remains. The default control gets A right and the write control gets it wrong.
  boost.grades[0]!.outcome = "incorrect";
  write.grades[0]!.outcome = "abstain";
  Object.assign(write.pair.rows[0]!.mnemic, {
    beliefVersionIds: [uuid(50001)],
    sourceEvidenceIds: ["database-s7-message"],
    retrievalAbstained: false,
  });
  boost.grades[4]!.outcome = "abstain"; // Excluded because the read arm overflowed.
  baseline.grades.splice(2, 1);
  read.grades.splice(4, 1);
  Object.assign(read.pair.rows[2]!.mnemic, { status: "context-overflow", inputTokens: 51 });
  Reflect.deleteProperty(read.pair.rows[2]!.mnemic, "answer");
  write.grades.splice(1, 1); // Missing vector grade on A does not affect Mnemic.
  const report = await compareSurvivalProfiles([write, baseline, read, boost]);
  expect(report.settings).not.toHaveProperty("resolutionProfile");
  expect(report.checkpoints[0]).toMatchObject({
    checkpoint: 50,
    selectedQuestions: 3,
    jointlyGradedQuestions: 1,
    includedIds: [a!.id],
    excluded: [
      { questionId: b!.id, ungraded: ["default:control"], contextOverflow: [] },
      { questionId: c!.id, ungraded: [], contextOverflow: ["rrf-v1:read_time_resolution"] },
    ],
    groups: [
      {
        profile: "default",
        controlCorrect: 1,
        variants: [
          {
            flag: "read_time_reinforcement",
            losses: [a!.id],
            contributionPercentagePoints: -100,
            probeChanges: [
              {
                questionId: a!.id,
                control: { outcome: "correct", goldCoverage: "none" },
                variant: { outcome: "incorrect", goldCoverage: "none" },
              },
            ],
          },
        ],
      },
      {
        profile: "rrf-v1",
        controlCorrect: 0,
        variants: [
          {
            flag: "read_time_resolution",
            gains: [a!.id],
            contributionPercentagePoints: 100,
            probeChanges: [
              {
                questionId: a!.id,
                control: { outcome: "abstain", goldCoverage: "complete" },
                variant: { outcome: "correct", goldCoverage: "none" },
              },
            ],
          },
        ],
      },
    ],
  });
  expect(report.missingFlags).toEqual([
    "retrieval_vector",
    "retrieval_keyword",
    "retrieval_entity",
    "retrieval_time",
    "memory_gate",
    "decay",
    "reranker",
    "authority_resolution",
  ]);
  expect(report.unsupportedFlags).toEqual([]);
  expect(await compareSurvivalProfiles([[baseline], boost, write, [read]])).toEqual(report);
  await expect(compareSurvivalMatrix([baseline, boost, write, read])).rejects.toThrow(
    "MISMATCHED_SURVIVAL_ABLATION_RUNS",
  );
});

it("returns null across both profiles if even one arm lacks grades for the checkpoint", async () => {
  const { baseline, boost, write, read } = runs();
  write.grades.splice(0, 6);
  const { checkpoints } = await compareSurvivalProfiles([baseline, boost, write, read]);
  expect(checkpoints[0]!.jointlyGradedQuestions).toBe(0);
  for (const group of checkpoints[0]!.groups) {
    expect(group.controlAccuracyPercent).toBeNull();
    expect(group.variants[0]!.contributionPercentagePoints).toBeNull();
  }
  expect(checkpoints[1]!.groups[1]!.variants[0]!.contributionPercentagePoints).toBe(0);
});

it("preserves profile-specific usage deltas, exposure and revisions without answer or source data", async () => {
  const { baseline, boost, write, read } = runs();
  for (const [i, draft] of [baseline, boost, write, read].entries()) {
    Object.assign(draft.pair, {
      metering: {
        pricingRevision: null,
        sdkCoverage: "complete",
        mnemicUsageBreakdown: {
          answers: { calls: 9, totalTokens: "10", estimatedCost: null },
          memory: {
            calls: 573,
            totalTokens: ["90", "97", "9007199254740983", "9007199254740981"][i],
            estimatedCost: null,
          },
        },
        usage: {
          mnemic: {
            totalTokens: ["100", "107", "9007199254740993", "9007199254740991"][i],
            estimatedCost: null,
          },
          "vector-memory": { totalTokens: "12", estimatedCost: null },
        },
      },
    });
  }
  const result = await compareSurvivalProfiles([baseline, boost, write, read]);
  expect(result.groups).toMatchObject([
    {
      profile: "default",
      control: { batches: [{ flagRevision: 1 }] },
      variants: [
        {
          selectionExposure: { variant: { versionSelections: 0 } },
          usageDelta: { totalTokens: "7", estimatedCost: null },
          usageDeltaByStage: { answers: { totalTokens: "0" }, memory: { totalTokens: "7" } },
        },
      ],
    },
    {
      profile: "rrf-v1",
      control: { batches: [{ flagRevision: 3 }] },
      variants: [
        {
          usageDelta: { totalTokens: "-2", estimatedCost: null },
          usageDeltaByStage: { answers: { totalTokens: "0" }, memory: { totalTokens: "-2" } },
        },
      ],
    },
  ]);
  expect(JSON.stringify(result)).not.toMatch(/private-answer|01956fd4|traceId|sourceEvidenceIds/);
});

it("covers ten distinct switches over 180 probes in independent, reordered batches", async () => {
  const flags = [
    "retrieval_vector",
    "retrieval_keyword",
    "retrieval_entity",
    "retrieval_time",
    "memory_gate",
    "authority_resolution",
    "read_time_reinforcement",
  ] as const;
  const report = await compareSurvivalProfiles([
    run(1, false, undefined, 20),
    run(2, true, undefined, 20).reverse(),
    run(3, true, "read_time_resolution", 20),
    run(11, true, "decay", 20),
    run(12, true, "reranker", 20).reverse(),
    ...flags.map((flag, i) => run(i + 4, false, flag, 20)).reverse(),
  ]);
  expect(report.missingFlags).toEqual([]);
  expect(report.groups.flatMap((g) => g.variants.map((v) => v.flag))).toEqual([
    ...flags,
    "decay",
    "reranker",
    "read_time_resolution",
  ]);
  expect(report.groups[1]!.variants[0]).toMatchObject({
    flag: "decay",
    decayProfile: "idle-30d-v1",
  });
  expect(report.groups[1]!.control).not.toHaveProperty("decayProfile");
  expect(report.groups[1]!.variants[1]).toMatchObject({
    flag: "reranker",
    rerankerProfile: scoreProfile,
    rerankCalls: 0,
  });
  expect(report.groups[1]!.control).not.toHaveProperty("rerankerProfile");
  expect(report.settings).not.toHaveProperty("rerankerProfile");
  expect(report.checkpoints.map((c) => [c.checkpoint, c.jointlyGradedQuestions])).toEqual([
    [50, 60],
    [100, 60],
    [500, 60],
  ]);
});

it.each<[string, (input: ReturnType<typeof runs>) => void, string]>([
  [
    "different control flags",
    ({ write }) => (write.pair.mnemicFlagsSnapshot.flags.retrieval_entity = true),
    "MISMATCHED_SURVIVAL_CONTROL",
  ],
  ["different seed", ({ write }) => write.pair.seed++, "MISMATCHED_SURVIVAL_ABLATION_RUNS"],
  [
    "different call limit",
    ({ read }) => read.pair.modelCallBudget.limit++,
    "MISMATCHED_SURVIVAL_ABLATION_BATCHES",
  ],
  [
    "different probes",
    ({ write }) => {
      write.pair.rows.pop();
      write.grades.splice(-2);
    },
    "MISMATCHED_SURVIVAL_ABLATION_BATCHES",
  ],
  [
    "shared project",
    ({ baseline, write }) => {
      for (const row of write.pair.rows)
        row.mnemic.projectId = baseline.pair.rows[0]!.mnemic.projectId;
    },
    "INVALID_SURVIVAL_BATCH_PROJECT",
  ],
  [
    "shared trace",
    ({ read, boost }) => (read.pair.rows[0]!.mnemic.traceId = boost.pair.rows[0]!.mnemic.traceId),
    "INVALID_SURVIVAL_BATCH_REPLAY",
  ],
  [
    "multiple toggles",
    ({ read }) => (read.pair.mnemicFlagsSnapshot.flags.memory_gate = false),
    "INVALID_SURVIVAL_ABLATION_FLAG",
  ],
])("rejects %s across the report", async (_reason, mutate, error) => {
  const input = runs();
  mutate(input);
  await expect(compareSurvivalProfiles(Object.values(input))).rejects.toThrow(error);
});

it("requires a variant per profile and rejects duplicate switches across profiles", async () => {
  const { baseline, boost, write, read } = runs();
  for (const input of [
    [],
    [baseline, boost],
    [write, read],
    [baseline, boost, write],
    [baseline, write, read],
  ])
    await expect(compareSurvivalProfiles(input)).rejects.toThrow("INCOMPLETE_SURVIVAL_MATRIX");
  await expect(
    compareSurvivalProfiles([
      baseline,
      run(5, false, "memory_gate"),
      write,
      run(6, true, "memory_gate"),
    ]),
  ).rejects.toThrow("DUPLICATE_SURVIVAL_FLAG");
});

function cli(text: string) {
  return spawnSync(process.execPath, ["--import", "tsx", "scripts/compare-survival-profiles.ts"], {
    cwd: fileURLToPath(new URL("..", import.meta.url)),
    env: { DATABASE_URL: "unusable" },
    encoding: "utf8",
    timeout: 10000,
    input: text,
  });
}
it("reads interleaved JSONL offline and never prints a partial report on a bad final record", () => {
  const { baseline, boost, write, read } = runs();
  const lines = [baseline, write, boost, read].map((d) => JSON.stringify(d)).join("\n");
  const ok = cli(lines);
  expect(ok.status, ok.stderr).toBe(0);
  expect(JSON.parse(ok.stdout).checkpoints[2]).toMatchObject({
    checkpoint: 500,
    jointlyGradedQuestions: 3,
  });
  const bad = cli(lines + '\n{"private-answer":');
  expect(bad.status).toBe(1);
  expect(bad.stdout).toBe("");
  expect(bad.stderr).toBe("INVALID_MEMORY_SURVIVAL_PROFILES\n");
});
