import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { buildMemorySurvivalDataset } from "../scripts/memory-survival-dataset.js";
import { scoreSurvivalPair } from "../scripts/survival-pair-scoring.js";

const dataset = buildMemorySurvivalDataset();
const project = dataset.projects[0]!;
const [first, second] = project.questions;

function row(question: (typeof project.questions)[number]) {
  return {
    questionId: question.id,
    mnemic: {
      questionId: question.id,
      untilSessionId: question.untilSessionId,
      status: "answered",
      inputTokens: 50,
      answer: "private-answer",
    },
    vectorMemory: {
      questionId: question.id,
      baseline: "vector-memory",
      status: "answered",
      inputTokens: 50,
      answer: "private-answer",
    },
  };
}

function input() {
  return {
    pair: {
      schemaVersion: 1,
      datasetId: dataset.datasetId,
      generationModel: "offline-chat",
      embeddingModel: "offline-embedding",
      extractionModel: "offline-extraction",
      seed: 42,
      inputTokenBudget: 50,
      topK: 3,
      rows: [row(first!), row(second!)],
    },
    grades: [
      { questionId: first!.id, method: "mnemic", outcome: "correct" },
      { questionId: first!.id, method: "vector-memory", outcome: "abstain" },
    ],
  };
}

it("scores each method independently and treats unanswered grades and context overflow separately", () => {
  const data = input();
  data.pair.rows.reverse();
  const side = data.pair.rows[0]!.vectorMemory;
  Object.assign(side, { status: "context-overflow", inputTokens: 51 });
  Reflect.deleteProperty(side, "answer");
  const report = scoreSurvivalPair(data);
  expect(report).toMatchObject({
    datasetId: dataset.datasetId,
    status: "insufficient-data",
    generationModel: "offline-chat",
    embeddingModel: "offline-embedding",
    extractionModel: "offline-extraction",
    seed: 42,
    topK: 3,
    inputTokenBudget: 50,
  });
  expect(report.checkpoints[0]).toMatchObject({
    checkpoint: 50,
    mnemic: { gradedQuestions: 1, outcomeCounts: { correct: 1, missing: 59 } },
    vectorMemory: {
      gradedQuestions: 1,
      outcomeCounts: { abstain: 1, "context-overflow": 1, missing: 58 },
    },
  });
  expect(report.checkpoints[0]!.mnemic.unscored).toContainEqual({
    questionId: second!.id,
    reason: "missing",
  });
  expect(JSON.stringify(report)).not.toContain("private-answer");
});

it.each([
  [
    "the wrong dataset",
    (data: ReturnType<typeof input>) => {
      data.pair.datasetId = "foreign";
    },
  ],
  [
    "an unsupported version",
    (data: ReturnType<typeof input>) => {
      data.pair.schemaVersion = 2;
    },
  ],
  [
    "a duplicate pair row",
    (data: ReturnType<typeof input>) => data.pair.rows.push(data.pair.rows[0]!),
  ],
  [
    "a foreign pair row",
    (data: ReturnType<typeof input>) => {
      data.pair.rows[0]!.questionId = "foreign";
    },
  ],
  [
    "a mismatched nested question",
    (data: ReturnType<typeof input>) => {
      data.pair.rows[0]!.vectorMemory.questionId = second!.id;
    },
  ],
  [
    "a mismatched cutoff",
    (data: ReturnType<typeof input>) => {
      data.pair.rows[0]!.mnemic.untilSessionId = project.sessions[499]!.id;
    },
  ],
  [
    "a mismatched baseline",
    (data: ReturnType<typeof input>) => {
      data.pair.rows[0]!.vectorMemory.baseline = "full-context";
    },
  ],
  [
    "an answer above budget",
    (data: ReturnType<typeof input>) => {
      data.pair.rows[0]!.mnemic.inputTokens = 51;
    },
  ],
  [
    "an overflow at the budget",
    (data: ReturnType<typeof input>) => {
      const side = data.pair.rows[1]!.mnemic;
      side.status = "context-overflow";
      Reflect.deleteProperty(side, "answer");
    },
  ],
  [
    "an overflow with an answer",
    (data: ReturnType<typeof input>) => {
      Object.assign(data.pair.rows[1]!.mnemic, { status: "context-overflow", inputTokens: 51 });
    },
  ],
  ["a duplicate grade", (data: ReturnType<typeof input>) => data.grades.push(data.grades[0]!)],
  [
    "a grade for an unrun probe",
    (data: ReturnType<typeof input>) => {
      data.grades[0]!.questionId = project.questions[3]!.id;
    },
  ],
  [
    "a grade for an overflow",
    (data: ReturnType<typeof input>) => {
      const side = data.pair.rows[0]!.mnemic;
      Object.assign(side, { status: "context-overflow", inputTokens: 51 });
      Reflect.deleteProperty(side, "answer");
    },
  ],
])("rejects %s", (_name, mutate) => {
  const data = input();
  mutate(data);
  expect(() => scoreSurvivalPair(data)).toThrow();
});

it("runs offline via the CLI and keeps failed input out of stderr", () => {
  const cwd = fileURLToPath(new URL("..", import.meta.url));
  const run = (data: ReturnType<typeof input>) =>
    spawnSync(process.execPath, ["--import", "tsx", "scripts/evaluate-survival-pair.ts"], {
      cwd,
      encoding: "utf8",
      input: JSON.stringify(data),
      timeout: 10_000,
    });
  const data = input();
  const success = run(data);
  expect(success.status).toBe(0);
  expect(success.stderr).toBe("");
  expect(JSON.parse(success.stdout)).toMatchObject({ status: "insufficient-data" });
  data.grades[0]!.questionId = "sensitive-value";
  const failure = run(data);
  expect(failure.status).toBe(1);
  expect(failure.stdout).toBe("");
  expect(failure.stderr).toBe("INVALID_MEMORY_SURVIVAL_PAIR\n");
});
