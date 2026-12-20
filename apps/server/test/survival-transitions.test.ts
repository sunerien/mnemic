import { expect, it } from "vitest";
import { scoreMemorySurvival } from "../scripts/memory-survival-scoring.js";
import { scoreSurvivalBatch } from "../scripts/survival-batch.js";
import { scoreSurvivalPair } from "../scripts/survival-pair-scoring.js";
import { datasetId, projects, submission, uuid } from "./fixtures/survival-submission.js";

const questions = projects[0]!.questions;
function outcome(index: number, grade: string, project = 0) {
  return { questionId: projects[project]!.questions[index]!.id, outcome: grade };
}

function standalone(mnemic: ReturnType<typeof outcome>[], vector = mnemic) {
  return scoreMemorySurvival({
    schemaVersion: 1,
    datasetId,
    generationModel: "offline",
    seed: 1,
    runs: [
      { method: "vector-memory", outcomes: vector },
      { method: "mnemic", outcomes: mnemic },
    ],
  });
}

it("reveals offsetting changes on matching probes even when the checkpoint total stays flat", () => {
  const early = [
    outcome(0, "correct"),
    outcome(1, "incorrect"),
    outcome(2, "correct"),
    outcome(0, "abstain", 1),
  ];
  const later = [
    outcome(3, "abstain"),
    outcome(4, "correct"),
    outcome(5, "correct"),
    outcome(3, "incorrect", 1),
  ];
  const report = standalone([...later, ...early].reverse(), [
    ...early,
    outcome(3, "correct"),
    outcome(4, "incorrect"),
    outcome(5, "abstain"),
    outcome(3, "correct", 1),
  ]);
  expect(report.status).toBe("insufficient-data");
  expect(report.transitions.map((t) => [t.fromCheckpoint, t.toCheckpoint])).toEqual([
    [50, 100],
    [50, 500],
    [100, 500],
  ]);
  expect(report.transitions[0]).toEqual({
    fromCheckpoint: 50,
    toCheckpoint: 100,
    expectedProbes: 60,
    jointlyGradedProbes: 4,
    mnemic: {
      retainedCorrect: 1,
      bothMissed: 1,
      retentionPercent: 50,
      deltaPercentagePoints: 0,
      losses: [{ fromQuestionId: questions[0]!.id, toQuestionId: questions[3]!.id }],
      gains: [{ fromQuestionId: questions[1]!.id, toQuestionId: questions[4]!.id }],
    },
    vectorMemory: {
      retainedCorrect: 1,
      bothMissed: 1,
      retentionPercent: 50,
      deltaPercentagePoints: 0,
      losses: [{ fromQuestionId: questions[2]!.id, toQuestionId: questions[5]!.id }],
      gains: [
        {
          fromQuestionId: projects[1]!.questions[0]!.id,
          toQuestionId: projects[1]!.questions[3]!.id,
        },
      ],
    },
  });
});

it.each(["missing", "error", "context-overflow"])(
  "excludes vector outcome %s from both methods only where that endpoint is used",
  (reason) => {
    const series = [outcome(0, "correct"), outcome(3, "incorrect"), outcome(6, "abstain")];
    const vector = [outcome(0, "incorrect"), outcome(6, "correct")];
    if (reason !== "missing") vector.push(outcome(3, reason));
    const { transitions } = standalone(series, vector);
    for (const t of [transitions[0], transitions[2]]) {
      expect(t!.jointlyGradedProbes).toBe(0);
      for (const result of [t!.mnemic, t!.vectorMemory])
        expect(result).toMatchObject({
          retentionPercent: null,
          deltaPercentagePoints: null,
          gains: [],
          losses: [],
        });
    }
    expect(transitions[1]).toMatchObject({
      jointlyGradedProbes: 1,
      mnemic: { retentionPercent: 0, deltaPercentagePoints: -100 },
      vectorMemory: { retentionPercent: null, deltaPercentagePoints: 100 },
    });
  },
);

it("restricts both methods to the same probes when Mnemic has mixed missing grades and overflows", () => {
  const draft = submission(0);
  const overflow = draft.pair.rows[0]!.mnemic;
  Object.assign(overflow, { status: "context-overflow", inputTokens: 51 });
  Reflect.deleteProperty(overflow, "answer");
  // Remove the first grade and leave the second probe's later Mnemic answer ungraded.
  Object.assign(draft.grades[8]!, { outcome: null });
  draft.grades[10]!.outcome = "incorrect";
  draft.grades.shift();
  const report = scoreSurvivalPair(draft);
  expect(report.transitions.map((t) => t.jointlyGradedProbes)).toEqual([1, 2, 2]);
  expect(report.transitions[0]).toMatchObject({
    mnemic: { retainedCorrect: 0, retentionPercent: 0, deltaPercentagePoints: -100 },
    vectorMemory: { retainedCorrect: 1, retentionPercent: 100, deltaPercentagePoints: 0 },
  });
  expect(report.checkpoints[0]!.mnemic.accuracyPercent).toBeNull();
});

it("never joins different projects or probe kinds when both endpoints have the same number of answers", () => {
  const { transitions } = standalone([
    outcome(0, "correct"),
    outcome(3, "incorrect", 1),
    outcome(7, "correct"),
  ]);
  expect(transitions.map((t) => t.jointlyGradedProbes)).toEqual([0, 0, 0]);
});

it("checks the endpoints directly when a missed answer recovers", () => {
  const { transitions } = standalone([
    outcome(0, "correct"),
    outcome(3, "incorrect"),
    outcome(6, "correct"),
  ]);
  expect(transitions.map((t) => t.mnemic.deltaPercentagePoints)).toEqual([-100, 0, 100]);
  expect(transitions[1]!.mnemic).toMatchObject({
    retainedCorrect: 1,
    retentionPercent: 100,
    gains: [],
    losses: [],
  });
});

it("explains a loss from a previously correct answer omitted from question reviews", () => {
  const draft = submission(0);
  const before = draft.pair.rows[1]!;
  const after = draft.pair.rows[4]!;
  before.mnemic.beliefVersionIds = [uuid(500), uuid(501)];
  before.mnemic.sourceEvidenceIds = ["database-s20-message", "database-s25-message"];
  after.mnemic.beliefVersionIds = [uuid(501)];
  after.mnemic.sourceEvidenceIds = ["database-s25-message"];
  before.vectorMemory.sessionIds = ["database-s20"];
  after.vectorMemory.sessionIds = [];
  draft.grades[8]!.outcome = "incorrect";
  draft.grades[9]!.outcome = "abstain";
  const report = scoreSurvivalPair(draft);
  expect(report.questionReviews.map((row) => row.questionId)).toEqual([after.questionId]);
  const ids = { fromQuestionId: before.questionId, toQuestionId: after.questionId };
  expect(report.transitions[0]!.mnemic.losses).toEqual([
    { ...ids, fromCoverage: "complete", toCoverage: "partial" },
  ]);
  expect(report.transitions[0]!.vectorMemory.losses).toEqual([
    { ...ids, fromCoverage: "partial", toCoverage: "none" },
  ]);
  expect(report.transitions[2]!.mnemic.gains).toEqual([
    {
      fromQuestionId: after.questionId,
      toQuestionId: draft.pair.rows[7]!.questionId,
      fromCoverage: "partial",
      toCoverage: "none",
    },
  ]);
  expect(JSON.stringify(report.transitions)).not.toMatch(
    /private-answer|01956fd4|database-s20-message|PostgreSQL/,
  );
});

it("distinguishes missing selection metadata from a known empty selection", () => {
  const draft = submission(0);
  Reflect.deleteProperty(draft.pair.rows[0]!.mnemic, "sourceEvidenceIds");
  draft.grades[6]!.outcome = "abstain";
  expect(scoreSurvivalPair(draft).transitions[0]!.mnemic.losses[0]).toMatchObject({
    fromCoverage: "unknown",
    toCoverage: "none",
  });
});

it("reconciles full-run changes with checkpoint accuracy independent of batch order", () => {
  const batches = projects.map((_, i) => submission(i));
  const single = scoreSurvivalPair({
    pair: { ...batches[0]!.pair, rows: batches.flatMap((d) => d.pair.rows) },
    grades: batches.flatMap((d) => d.grades),
  });
  const report = scoreSurvivalBatch(batches.reverse());
  expect(report.status).toBe("pass");
  expect(report.transitions).toEqual(single.transitions);
  expect(report.transitions.map((t) => t.jointlyGradedProbes)).toEqual([60, 60, 60]);
  expect(report.transitions.map((t) => t.mnemic.deltaPercentagePoints)).toEqual([-10, -10, 0]);
  expect(report.transitions[0]!.mnemic).toMatchObject({
    retainedCorrect: 42,
    retentionPercent: 87.5,
    bothMissed: 12,
  });
  expect(report.transitions[0]!.mnemic.losses).toHaveLength(6);
  expect(report.transitions[0]!.vectorMemory.retentionPercent).toBe(100);
});
