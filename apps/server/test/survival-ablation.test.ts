import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { DEFAULT_FEATURE_FLAGS } from "@mnemic/shared/flags";
import { expect, it } from "vitest";
import { buildMemorySurvivalDataset } from "../scripts/memory-survival-dataset.js";
import { uuid } from "./fixtures/survival-submission.js";

const dataset = buildMemorySurvivalDataset();
const probes = dataset.projects[0]!.questions.slice(0, 6);
const ids = probes.map(({ id }) => id);
const cwd = fileURLToPath(new URL("..", import.meta.url));
type Grade = "correct" | "incorrect" | "abstain" | null;

function artifact(grades: Grade[], gate: boolean) {
  return {
    pair: {
      schemaVersion: 1,
      datasetId: dataset.datasetId,
      generationModel: "offline-chat",
      embeddingModel: "offline-embedding",
      extractionModel: "offline-extraction",
      seed: 42,
      topK: 3,
      inputTokenBudget: 50,
      mnemicFlagsSnapshot: {
        schema_version: 1,
        revision: gate ? 5 : 6,
        flags: { ...DEFAULT_FEATURE_FLAGS, memory_gate: gate },
      },
      rows: probes.map(({ id, untilSessionId }) => ({
        questionId: id,
        mnemic: {
          questionId: id,
          untilSessionId,
          status: "answered",
          inputTokens: 50,
          answer: "private-answer",
        },
        vectorMemory: {
          questionId: id,
          baseline: "vector-memory",
          status: "answered",
          inputTokens: 49,
          answer: "private-answer",
        },
      })),
    },
    grades: grades.map((outcome, index) => ({
      questionId: ids[index]!,
      method: "mnemic",
      outcome,
    })),
  };
}

function input() {
  return {
    control: artifact(["incorrect", "correct", "abstain", null, "correct", "correct"], true),
    variant: artifact(["correct", "incorrect", "correct", "correct", null, "correct"], false),
  };
}

function run(data: unknown) {
  return spawnSync(process.execPath, ["--import", "tsx", "scripts/compare-survival-ablation.ts"], {
    cwd,
    input: JSON.stringify(data),
    encoding: "utf8",
    timeout: 10_000,
  });
}

it("compares the same graded probes and exposes omissions at each checkpoint", () => {
  const data = input();
  const overflow = data.variant.pair.rows[4]!.mnemic;
  Object.assign(overflow, { status: "context-overflow", inputTokens: 51 });
  Reflect.deleteProperty(overflow, "answer");
  data.variant.grades.splice(4, 1);
  data.variant.pair.rows.reverse();
  const result = run(data);
  expect(result.status, result.stderr).toBe(0);
  expect(result.stderr).toBe("");
  expect(result.stdout).not.toContain("private-answer");
  const report = JSON.parse(result.stdout);
  expect(report).toMatchObject({
    datasetId: dataset.datasetId,
    flag: "memory_gate",
    controlFlagsSnapshot: data.control.pair.mnemicFlagsSnapshot,
    variantFlagsSnapshot: data.variant.pair.mnemicFlagsSnapshot,
    checkpoints: [
      {
        checkpoint: 50,
        selectedQuestions: 3,
        jointlyGradedQuestions: 3,
        controlCorrect: 1,
        variantCorrect: 2,
        gains: [ids[0], ids[2]],
        losses: [ids[1]],
        excluded: [],
      },
      {
        checkpoint: 100,
        selectedQuestions: 3,
        jointlyGradedQuestions: 1,
        controlCorrect: 1,
        variantCorrect: 1,
        deltaPercentagePoints: 0,
        excluded: [
          { questionId: ids[3], control: "ungraded", variant: "correct" },
          { questionId: ids[4], control: "correct", variant: "context-overflow" },
        ],
      },
      {
        checkpoint: 500,
        selectedQuestions: 0,
        jointlyGradedQuestions: 0,
        controlAccuracyPercent: null,
        variantAccuracyPercent: null,
        deltaPercentagePoints: null,
      },
    ],
  });
  expect(report).not.toHaveProperty("selectionExposure");
  expect(report.checkpoints[0].controlAccuracyPercent).toBeCloseTo(100 / 3);
  expect(report.checkpoints[0].variantAccuracyPercent).toBeCloseTo(200 / 3);
  expect(report.checkpoints[0].deltaPercentagePoints).toBeCloseTo(100 / 3);
});

it("leaves a selected checkpoint without any jointly graded probes unscored", () => {
  const data = input();
  data.variant.grades = [];
  const result = run(data);
  expect(result.status, result.stderr).toBe(0);
  expect(JSON.parse(result.stdout).checkpoints[0]).toMatchObject({
    selectedQuestions: 3,
    jointlyGradedQuestions: 0,
    deltaPercentagePoints: null,
    probeChanges: [],
  });
});

it("reports grade and evidence changes in probe order without leaking sources", () => {
  const data = input();
  const [first, second, third] = data.variant.pair.rows;
  Object.assign(first!.mnemic, { beliefVersionIds: [], sourceEvidenceIds: [] });
  // Two versions citing the same message cover only one of the two required sources.
  Object.assign(second!.mnemic, {
    beliefVersionIds: [uuid(1), uuid(2)],
    sourceEvidenceIds: ["database-s20-message", "database-s20-message"],
  });
  Object.assign(third!.mnemic, {
    beliefVersionIds: [uuid(3)],
    sourceEvidenceIds: ["database-s25-message"],
  });
  data.variant.pair.rows.reverse();
  const result = run(data);
  expect(result.status, result.stderr).toBe(0);
  const [early, middle, late] = JSON.parse(result.stdout).checkpoints;
  expect(early.probeChanges).toEqual([
    {
      questionId: ids[0],
      control: { outcome: "incorrect", goldCoverage: "unknown" },
      variant: { outcome: "correct", goldCoverage: "none" },
    },
    {
      questionId: ids[1],
      control: { outcome: "correct", goldCoverage: "unknown" },
      variant: { outcome: "incorrect", goldCoverage: "partial" },
    },
    {
      questionId: ids[2],
      control: { outcome: "abstain", goldCoverage: "unknown" },
      variant: { outcome: "correct", goldCoverage: "complete" },
    },
  ]);
  expect(middle.probeChanges).toEqual([]);
  expect(late.probeChanges).toEqual([]);
  expect(result.stdout).not.toMatch(
    /private-answer|01956fd4|database-s\d+-message|sourceEvidenceIds/,
  );
});

it("explains a different miss or coverage without inventing an accuracy change", () => {
  const control = artifact(["incorrect", "correct", "correct"], true);
  const variant = artifact(["abstain", "correct", "correct"], false);
  for (const [index, side] of [control, variant].entries()) {
    Object.assign(side.pair.rows[1]!.mnemic, {
      beliefVersionIds: index === 0 ? [uuid(4)] : [uuid(5), uuid(6)],
      sourceEvidenceIds: ["database-s20-message", "database-s25-message"].slice(0, index + 1),
    });
  }
  const result = run({ control, variant });
  expect(result.status, result.stderr).toBe(0);
  expect(JSON.parse(result.stdout).checkpoints[0]).toMatchObject({
    gains: [],
    losses: [],
    deltaPercentagePoints: 0,
    probeChanges: [
      { questionId: ids[0], control: { outcome: "incorrect" }, variant: { outcome: "abstain" } },
      {
        questionId: ids[1],
        control: { goldCoverage: "partial" },
        variant: { goldCoverage: "complete" },
      },
    ],
  });
});

it.each([
  [
    "a missing snapshot",
    ({ variant }) => Reflect.deleteProperty(variant.pair, "mnemicFlagsSnapshot"),
  ],
  ["the same flags", ({ variant }) => (variant.pair.mnemicFlagsSnapshot.flags.memory_gate = true)],
  [
    "two changed flags",
    ({ variant }) => (variant.pair.mnemicFlagsSnapshot.flags.retrieval_vector = false),
  ],
  [
    "an unsupported ablation",
    ({ variant }) => {
      variant.pair.mnemicFlagsSnapshot.flags.memory_gate = true;
      variant.pair.mnemicFlagsSnapshot.flags.read_time_resolution = true;
    },
  ],
  ["a different seed", ({ variant }) => (variant.pair.seed = 99)],
  ["a different model", ({ variant }) => (variant.pair.extractionModel = "private-mismatch")],
  ["a different budget", ({ variant }) => (variant.pair.inputTokenBudget = 51)],
  [
    "a different probe set",
    ({ variant }) => {
      const { id, untilSessionId } = dataset.projects[1]!.questions[0]!;
      const row = variant.pair.rows[0]!;
      row.questionId = id;
      row.mnemic.questionId = id;
      row.mnemic.untilSessionId = untilSessionId;
      row.vectorMemory.questionId = id;
      variant.grades[0]!.questionId = id;
    },
  ],
  [
    "a repeated vector grade",
    ({ variant }) => {
      const entry = { questionId: ids[0]!, method: "vector-memory", outcome: "correct" as const };
      variant.grades.push(entry, entry);
    },
  ],
] as [string, (data: ReturnType<typeof input>) => unknown][])(
  "rejects %s with a fixed diagnostic",
  (_label, mutate) => {
    const data = input();
    mutate(data);
    const result = run(data);
    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe("INVALID_MEMORY_SURVIVAL_ABLATION\n");
  },
);
