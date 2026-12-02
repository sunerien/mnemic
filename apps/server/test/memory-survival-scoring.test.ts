import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { buildMemorySurvivalDataset } from "../scripts/memory-survival-dataset.js";
import { scoreMemorySurvival } from "../scripts/memory-survival-scoring.js";

const dataset = buildMemorySurvivalDataset();
const questions = dataset.projects.flatMap((project) => project.questions);

function annotations(correctByCheckpoint: readonly number[]) {
  return dataset.checkpoints.flatMap((checkpoint, index) =>
    questions
      .filter((question) => question.checkpoint === checkpoint)
      .map(({ id }, questionNumber) => ({
        questionId: id,
        outcome: questionNumber < correctByCheckpoint[index]! ? "correct" : "incorrect",
      })),
  );
}

function input() {
  return {
    schemaVersion: 1,
    datasetId: dataset.datasetId,
    generationModel: "offline-example",
    seed: 42,
    runs: [
      { method: "mnemic", outcomes: annotations([48, 42, 36]) },
      { method: "vector-memory", outcomes: annotations([47, 41, 35]) },
    ],
  };
}

it("passes all exact checkpoints when Mnemic strictly leads the vector baseline", () => {
  const data = input();
  data.runs.reverse();
  data.runs[0]!.outcomes.reverse();
  const report = scoreMemorySurvival(data);
  expect(report).toMatchObject({ schemaVersion: 1, datasetId: dataset.datasetId, status: "pass" });
  expect(
    report.checkpoints.map((item) => ({
      checkpoint: item.checkpoint,
      status: item.status,
      minimumAccuracyPercent: item.minimumAccuracyPercent,
      accuracyPercent: item.mnemic.accuracyPercent,
      leadPercentagePoints: item.leadPercentagePoints,
      shortfallPercentagePoints: item.shortfallPercentagePoints,
    })),
  ).toEqual([
    {
      checkpoint: 50,
      status: "pass",
      minimumAccuracyPercent: 80,
      accuracyPercent: 80,
      leadPercentagePoints: 100 / 60,
      shortfallPercentagePoints: 0,
    },
    {
      checkpoint: 100,
      status: "pass",
      minimumAccuracyPercent: 70,
      accuracyPercent: 70,
      leadPercentagePoints: 100 / 60,
      shortfallPercentagePoints: 0,
    },
    {
      checkpoint: 500,
      status: "pass",
      minimumAccuracyPercent: 60,
      accuracyPercent: 60,
      leadPercentagePoints: 100 / 60,
      shortfallPercentagePoints: 0,
    },
  ]);
  expect(report.checkpoints[0]?.mnemic).toMatchObject({
    expectedQuestions: 60,
    outcomeCounts: {
      correct: 48,
      incorrect: 12,
      abstain: 0,
      "context-overflow": 0,
      error: 0,
      missing: 0,
    },
    byKind: [
      { kind: "session-7-choice", outcomeCounts: { correct: 16, incorrect: 4 } },
      { kind: "changed-since-session-20", outcomeCounts: { correct: 16, incorrect: 4 } },
      { kind: "current-choice", outcomeCounts: { correct: 16, incorrect: 4 } },
    ],
  });
});

it("reports the shortfall, a tied baseline and a negative lead independently", () => {
  const data = input();
  data.runs[0]!.outcomes = annotations([47, 42, 36]);
  data.runs[1]!.outcomes = annotations([46, 42, 37]);
  const report = scoreMemorySurvival(data);
  expect(report.status).toBe("fail");
  expect(report.checkpoints).toMatchObject([
    {
      checkpoint: 50,
      status: "fail",
      meetsThreshold: false,
      beatsVectorMemory: true,
      shortfallPercentagePoints: 100 / 60,
    },
    {
      checkpoint: 100,
      status: "fail",
      meetsThreshold: true,
      beatsVectorMemory: false,
      leadPercentagePoints: 0,
    },
    {
      checkpoint: 500,
      status: "fail",
      meetsThreshold: true,
      beatsVectorMemory: false,
      leadPercentagePoints: -100 / 60,
    },
  ]);
});

it("keeps missing, overflow and errors separate from graded abstentions", () => {
  const data = input();
  const outcomes = data.runs[0]!.outcomes;
  const [missing] = outcomes.splice(0, 1);
  outcomes[0]!.outcome = "context-overflow";
  outcomes[1]!.outcome = "error";
  outcomes[2]!.outcome = "abstain";
  const report = scoreMemorySurvival(data);
  expect(report.status).toBe("insufficient-data");
  expect(report.checkpoints[0]).toMatchObject({
    status: "insufficient-data",
    meetsThreshold: null,
    beatsVectorMemory: null,
    leadPercentagePoints: null,
    shortfallPercentagePoints: null,
    mnemic: {
      accuracyPercent: null,
      expectedQuestions: 60,
      gradedQuestions: 57,
      outcomeCounts: { missing: 1, "context-overflow": 1, error: 1, abstain: 1 },
      unscored: [
        { questionId: missing!.questionId, reason: "missing" },
        { questionId: outcomes[0]!.questionId, reason: "context-overflow" },
        { questionId: outcomes[1]!.questionId, reason: "error" },
      ],
    },
  });
  expect(report.checkpoints[1]?.status).toBe("pass");
});

it("records a known absolute failure even when vector evidence is incomplete", () => {
  const data = input();
  data.runs[0]!.outcomes[0]!.outcome = "abstain";
  data.runs[1]!.outcomes.shift();
  expect(scoreMemorySurvival(data).checkpoints[0]).toMatchObject({
    status: "fail",
    meetsThreshold: false,
    beatsVectorMemory: null,
    mnemic: { gradedQuestions: 60, outcomeCounts: { correct: 47, abstain: 1 } },
  });
});

it.each([
  [
    "an unknown dataset",
    (data: ReturnType<typeof input>) => {
      data.datasetId = "other";
    },
  ],
  ["a missing method", (data: ReturnType<typeof input>) => data.runs.pop()],
  [
    "a duplicate method",
    (data: ReturnType<typeof input>) => {
      data.runs[1]!.method = "mnemic";
    },
  ],
  [
    "an unknown question",
    (data: ReturnType<typeof input>) => {
      data.runs[0]!.outcomes[0]!.questionId = "unknown";
    },
  ],
  [
    "a duplicate question",
    (data: ReturnType<typeof input>) => {
      data.runs[0]!.outcomes[0]!.questionId = data.runs[0]!.outcomes[1]!.questionId;
    },
  ],
  [
    "an invalid outcome",
    (data: ReturnType<typeof input>) => {
      data.runs[0]!.outcomes[0]!.outcome = "unknown";
    },
  ],
])("rejects %s", (_name, mutate) => {
  const data = input();
  mutate(data);
  expect(() => scoreMemorySurvival(data)).toThrow();
});

it("runs the scoring CLI and keeps invalid input out of diagnostics", () => {
  function execute(input: string) {
    return spawnSync(process.execPath, ["--import", "tsx", "scripts/evaluate-memory-survival.ts"], {
      cwd: fileURLToPath(new URL("..", import.meta.url)),
      input,
      encoding: "utf8",
      timeout: 10_000,
    });
  }
  const valid = execute(JSON.stringify(input()));
  expect(valid.status).toBe(0);
  expect(valid.stderr).toBe("");
  expect(JSON.parse(valid.stdout)).toMatchObject({ status: "pass" });
  const invalid = execute("private-input");
  expect(invalid.status).toBe(1);
  expect(invalid.stdout).toBe("");
  expect(invalid.stderr).toBe("INVALID_MEMORY_SURVIVAL_EVALUATION\n");
});
