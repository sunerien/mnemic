import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { buildMemorySurvivalDataset } from "../scripts/memory-survival-dataset.js";
import { prepareSurvivalReview, scoreSurvivalPair } from "../scripts/survival-pair-scoring.js";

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

it("explains each checkpoint lead without changing the full 60-question acceptance tests", () => {
  const data = input();
  data.pair.rows = [];
  data.grades = [];
  // Correct answer ranges are half-open. Shift the vector range at 50 to get wins on both sides.
  for (const [checkpoint, mnemicEnd, vectorStart, vectorEnd] of [
    [50, 48, 2, 49],
    [100, 42, 0, 42],
    [500, 35, 0, 36],
  ] as const) {
    const questions = dataset.projects.flatMap((p) =>
      p.questions.filter((q) => q.checkpoint === checkpoint),
    );
    for (const [index, question] of questions.entries()) {
      const mnemic = index < mnemicEnd;
      const vector = index >= vectorStart && index < vectorEnd;
      data.pair.rows.unshift(row(question));
      data.grades.push(
        { questionId: question.id, method: "mnemic", outcome: mnemic ? "correct" : "abstain" },
        {
          questionId: question.id,
          method: "vector-memory",
          outcome: vector ? "correct" : "incorrect",
        },
      );
    }
  }
  const report = scoreSurvivalPair(data);
  const [early, middle, late] = report.checkpoints;
  expect(early).toMatchObject({
    status: "pass",
    meetsThreshold: true,
    leadPercentagePoints: 100 / 60,
    diagnostics: {
      selectedQuestions: 60,
      jointlyGradedQuestions: 60,
      bothCorrect: 46,
      mnemicOnlyCorrectIds: [first!.id, second!.id],
      vectorOnlyCorrectIds: [dataset.projects[16]!.questions[0]!.id],
      excludedIds: [],
    },
  });
  expect(early!.diagnostics.bothMissedIds).toHaveLength(11);
  expect(middle).toMatchObject({
    status: "fail",
    meetsThreshold: true,
    beatsVectorMemory: false,
    leadPercentagePoints: 0,
    diagnostics: { bothCorrect: 42, mnemicOnlyCorrectIds: [], vectorOnlyCorrectIds: [] },
  });
  expect(late).toMatchObject({
    status: "fail",
    shortfallPercentagePoints: 100 / 60,
    leadPercentagePoints: -100 / 60,
    diagnostics: {
      bothCorrect: 35,
      mnemicOnlyCorrectIds: [],
      vectorOnlyCorrectIds: [dataset.projects[11]!.questions[8]!.id],
    },
  });
  expect(report.questionReviews).toHaveLength(14 + 18 + 25);
  expect(JSON.stringify(report)).not.toContain("private-answer");
});

it("excludes ungraded and overflow pairs without turning unselected probes into losses", () => {
  const data = input();
  const [a, b, c] = project.questions;
  data.pair.rows = [row(c!), row(b!), row(a!)];
  const overflow = data.pair.rows[0]!.mnemic;
  Object.assign(overflow, { status: "context-overflow", inputTokens: 51 });
  Reflect.deleteProperty(overflow, "answer");
  data.grades.push(
    { questionId: b!.id, method: "mnemic", outcome: "correct" },
    { questionId: c!.id, method: "vector-memory", outcome: "correct" },
  );
  const report = scoreSurvivalPair(data);
  expect(report.checkpoints[0]).toMatchObject({
    status: "insufficient-data",
    leadPercentagePoints: null,
    diagnostics: {
      selectedQuestions: 3,
      jointlyGradedQuestions: 1,
      bothCorrect: 0,
      mnemicOnlyCorrectIds: [a!.id],
      vectorOnlyCorrectIds: [],
      bothMissedIds: [],
      excludedIds: [b!.id, c!.id],
    },
  });
  for (const checkpoint of report.checkpoints.slice(1)) {
    expect(checkpoint.diagnostics).toMatchObject({
      selectedQuestions: 0,
      jointlyGradedQuestions: 0,
      bothCorrect: 0,
      mnemicOnlyCorrectIds: [],
      vectorOnlyCorrectIds: [],
      bothMissedIds: [],
      excludedIds: [],
    });
  }
});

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
  const report = JSON.parse(success.stdout);
  expect(report.status).toBe("insufficient-data");
  expect(report.checkpoints[0].diagnostics).toMatchObject({
    mnemicOnlyCorrectIds: [first!.id],
    excludedIds: [second!.id],
    missesByGoldCoverage: {
      mnemic: { unknown: [] },
      vectorMemory: { unknown: [first!.id] },
    },
  });
  expect(success.stdout).not.toContain("private-answer");
  data.grades[0]!.questionId = "sensitive-value";
  const failure = run(data);
  expect(failure.status).toBe(1);
  expect(failure.stdout).toBe("");
  expect(failure.stderr).toBe("INVALID_MEMORY_SURVIVAL_PAIR\n");
});

const traceId = "01956fd4-265a-76f0-9afa-a64c9f575690";
const versionId = "01956fd4-265b-76f0-9afa-a64c9f575691";

it("groups only graded misses by each method's distinct selected gold evidence", () => {
  const data = input();
  const questions = [...project.questions.slice(0, 3), dataset.projects[1]!.questions[0]!];
  const [a, b, c, d] = questions.map((q) => q.id);
  data.pair.rows = questions.map(row);
  data.grades = questions.flatMap(({ id }) => [
    { questionId: id, method: "mnemic", outcome: "incorrect" },
    { questionId: id, method: "vector-memory", outcome: "abstain" },
  ]);
  const [early, change, current] = data.pair.rows;
  Object.assign(early!.mnemic, {
    beliefVersionIds: [versionId],
    sourceEvidenceIds: ["database-s7-message"],
  });
  Object.assign(early!.vectorMemory, { sessionIds: [] });
  // Two versions with the same source cannot cover both session 20 and session 25.
  Object.assign(change!.mnemic, {
    beliefVersionIds: [versionId, "01956fd4-265b-76f0-9afa-a64c9f575692"],
    sourceEvidenceIds: ["database-s20-message", "database-s20-message"],
  });
  Object.assign(change!.vectorMemory, { sessionIds: ["database-s7", "database-s25"] });
  Object.assign(current!.mnemic, {
    beliefVersionIds: [versionId],
    sourceEvidenceIds: ["database-s7-message"],
  });
  Object.assign(current!.vectorMemory, { sessionIds: ["database-s25"] });
  Object.assign(current!, { review: { goldEvidenceIds: ["database-s7-message"] } });
  data.pair.rows.reverse();
  const report = scoreSurvivalPair(data);
  expect(report.checkpoints[0]!.diagnostics.bothMissedIds).toEqual([a, b, c, d]);
  expect(report.checkpoints[0]!.diagnostics.missesByGoldCoverage).toEqual({
    mnemic: { complete: [a], partial: [b], none: [c], unknown: [d] },
    vectorMemory: { complete: [c], partial: [b], none: [a], unknown: [d] },
  });
  expect(report.checkpoints[1]!.diagnostics.missesByGoldCoverage.mnemic).toEqual({
    complete: [],
    partial: [],
    none: [],
    unknown: [],
  });
});

it("keeps an independently graded miss when its counterpart is ungraded or over budget", () => {
  const data = input();
  data.grades = [
    { questionId: first!.id, method: "vector-memory", outcome: "incorrect" },
    { questionId: second!.id, method: "mnemic", outcome: "abstain" },
  ];
  const overflow = data.pair.rows[0]!.mnemic;
  Object.assign(overflow, { status: "context-overflow", inputTokens: 51 });
  Reflect.deleteProperty(overflow, "answer");
  const report = scoreSurvivalPair(data);
  expect(report.checkpoints[0]!.diagnostics).toMatchObject({
    jointlyGradedQuestions: 0,
    excludedIds: [first!.id, second!.id],
    missesByGoldCoverage: {
      mnemic: { unknown: [second!.id] },
      vectorMemory: { unknown: [first!.id] },
    },
  });
});

it("lists the reviewable disagreement with independent gold and retrieved source references", () => {
  const data = input();
  const [correct, changed] = data.pair.rows;
  data.grades[1]!.outcome = "correct";
  data.grades.push({ questionId: changed!.questionId, method: "mnemic", outcome: "incorrect" });
  Object.assign(changed!.mnemic, {
    traceId,
    beliefVersionIds: [versionId],
    retrievalAbstained: false,
    ignored: "private-metadata",
  });
  Object.assign(changed!.vectorMemory, { sessionIds: [project.sessions[19]!.id] });
  data.pair.rows = [changed!, correct!];

  const report = scoreSurvivalPair(data);
  expect(report.questionReviews).toEqual([
    {
      questionId: changed!.questionId,
      checkpoint: 50,
      kind: "changed-since-session-20",
      goldEvidenceIds: ["database-s20-message", "database-s25-message"],
      mnemic: {
        outcome: "incorrect",
        inputTokens: 50,
        traceId,
        beliefVersionIds: [versionId],
        sourceEvidenceIds: null,
        selectedGoldEvidenceIds: null,
        missingGoldEvidenceIds: null,
        retrievalAbstained: false,
      },
      vectorMemory: {
        outcome: "ungraded",
        inputTokens: 50,
        sessionIds: ["database-s20"],
        selectedGoldEvidenceIds: ["database-s20-message"],
        missingGoldEvidenceIds: ["database-s25-message"],
      },
    },
  ]);
  expect(JSON.stringify(report)).not.toMatch(/private-answer|private-metadata/);
});

it("keeps the selected version order but counts shared message evidence only once", () => {
  const data = input();
  const sourceEvidenceIds = [
    "database-s25-message",
    "database-s25-message",
    "database-s20-message",
  ];
  Object.assign(data.pair.rows[1]!.mnemic, {
    beliefVersionIds: [
      versionId,
      "01956fd4-265b-76f0-9afa-a64c9f575692",
      "01956fd4-265b-76f0-9afa-a64c9f575693",
    ],
    sourceEvidenceIds,
  });
  const report = scoreSurvivalPair(data);
  expect(report.questionReviews[1]!.mnemic).toMatchObject({
    sourceEvidenceIds,
    selectedGoldEvidenceIds: ["database-s20-message", "database-s25-message"],
    missingGoldEvidenceIds: [],
    outcome: "ungraded",
  });
});

it.each([
  { beliefVersionIds: [versionId], sourceEvidenceIds: ["package-manager-s7-message"] },
  { beliefVersionIds: [versionId], sourceEvidenceIds: ["database-s51-message"] },
  { beliefVersionIds: [versionId], sourceEvidenceIds: ["database-s7"] },
  { beliefVersionIds: [versionId], sourceEvidenceIds: [] },
  {
    beliefVersionIds: [versionId, versionId],
    sourceEvidenceIds: ["database-s7-message", "database-s8-message"],
  },
  {
    beliefVersionIds: [versionId, versionId.toUpperCase()],
    sourceEvidenceIds: ["database-s7-message", "database-s8-message"],
  },
  { sourceEvidenceIds: ["database-s7-message"] },
])("rejects invalid version provenance even on a both-correct probe (%j)", (sources) => {
  const data = input();
  data.grades[1]!.outcome = "correct";
  Object.assign(data.pair.rows[0]!.mnemic, sources);
  expect(() => scoreSurvivalPair(data)).toThrow("INVALID_SURVIVAL_MNEMIC_SOURCES");
  expect(() => prepareSurvivalReview(data.pair)).toThrow("INVALID_SURVIVAL_MNEMIC_SOURCES");
});

it("retains unavailable references and distinguishes selected overflow sources from a grade", () => {
  const data = input();
  const side = data.pair.rows[0]!.vectorMemory;
  Object.assign(side, {
    status: "context-overflow",
    inputTokens: 51,
    sessionIds: [project.sessions[6]!.id],
  });
  Reflect.deleteProperty(side, "answer");
  data.grades.pop();
  const report = scoreSurvivalPair(data);
  expect(report.questionReviews[0]).toMatchObject({
    questionId: first!.id,
    mnemic: { outcome: "correct", traceId: null, beliefVersionIds: null, retrievalAbstained: null },
    vectorMemory: {
      outcome: "context-overflow",
      sessionIds: ["database-s7"],
      selectedGoldEvidenceIds: ["database-s7-message"],
      missingGoldEvidenceIds: [],
    },
  });
  expect(report.questionReviews[1]?.vectorMemory).toMatchObject({
    outcome: "ungraded",
    sessionIds: null,
    selectedGoldEvidenceIds: null,
    missingGoldEvidenceIds: null,
  });
});

it.each([
  ["outside the project", [dataset.projects[1]!.sessions[0]!.id]],
  ["after the cutoff", [project.sessions[50]!.id]],
  ["with duplicates", [project.sessions[0]!.id, project.sessions[0]!.id]],
  ["out of order", [project.sessions[1]!.id, project.sessions[0]!.id]],
  ["above topK", project.sessions.slice(0, 4).map(({ id }) => id)],
])(
  "rejects a source selection %s even when both answers are graded correct",
  (_label, sessionIds) => {
    const data = input();
    data.grades[1]!.outcome = "correct";
    Object.assign(data.pair.rows[0]!.vectorMemory, { sessionIds });
    expect(() => scoreSurvivalPair(data)).toThrow("INVALID_SURVIVAL_VECTOR_SOURCES");
  },
);

it("prepares a draft in dataset order with answers and canonical gold for human grading", () => {
  const { pair } = input();
  pair.rows.reverse();
  const changed = pair.rows[0]!;
  Object.assign(changed.mnemic, { ignored: "private-metadata" });
  Object.assign(changed.vectorMemory, { status: "context-overflow", inputTokens: 51 });
  Reflect.deleteProperty(changed.vectorMemory, "answer");
  Object.assign(changed, { review: { referenceAnswer: "forged" } });
  const draft = prepareSurvivalReview(pair);
  expect(draft.pair.rows.map(({ questionId }) => questionId)).toEqual([first!.id, second!.id]);
  expect(draft.pair.rows[1]).toMatchObject({
    review: {
      question: second!.text,
      referenceAnswer: true,
      goldEvidenceIds: ["database-s20-message", "database-s25-message"],
    },
    mnemic: { answer: "private-answer" },
    vectorMemory: { status: "context-overflow" },
  });
  expect(JSON.stringify(draft)).not.toMatch(/forged|private-metadata/);
  expect(draft.grades).toEqual([
    { questionId: first!.id, method: "mnemic", outcome: null },
    { questionId: first!.id, method: "vector-memory", outcome: null },
    { questionId: second!.id, method: "mnemic", outcome: null },
  ]);

  const scored = scoreSurvivalPair({
    ...draft,
    grades: draft.grades.map((entry, index) => ({
      ...entry,
      outcome: index === 0 ? "correct" : null,
    })),
  });
  expect(scored.checkpoints[0]).toMatchObject({
    mnemic: { outcomeCounts: { correct: 1, missing: 59 } },
    vectorMemory: { outcomeCounts: { "context-overflow": 1, missing: 59 } },
  });
  expect(JSON.stringify(scored)).not.toMatch(/private-answer|referenceAnswer/);
});

it("uses the same validation for draft generation and scoring", () => {
  const { pair } = input();
  Object.assign(pair.rows[0]!.vectorMemory, { sessionIds: [project.sessions[50]!.id] });
  expect(() => prepareSurvivalReview(pair)).toThrow("INVALID_SURVIVAL_VECTOR_SOURCES");
});

it("rejects duplicate and ineligible draft placeholders", () => {
  const { pair } = input();
  const draft = prepareSurvivalReview(pair);
  expect(() =>
    scoreSurvivalPair({ ...draft, grades: [...draft.grades, draft.grades[0]!] }),
  ).toThrow("INVALID_SURVIVAL_GRADE");

  const side = draft.pair.rows[0]!.mnemic;
  Object.assign(side, { status: "context-overflow", inputTokens: 51 });
  Reflect.deleteProperty(side, "answer");
  expect(() => scoreSurvivalPair(draft)).toThrow("INVALID_SURVIVAL_GRADE");
});

it("writes a directly scoreable draft with the offline CLI", () => {
  const cwd = fileURLToPath(new URL("..", import.meta.url));
  const command = (script: string, input: string) =>
    spawnSync(process.execPath, ["--import", "tsx", script], {
      cwd,
      encoding: "utf8",
      input,
      timeout: 10_000,
    });
  const generation = command("scripts/prepare-survival-review.ts", JSON.stringify(input().pair));
  expect(generation.status).toBe(0);
  const scoring = command("scripts/evaluate-survival-pair.ts", generation.stdout);
  expect(scoring.status).toBe(0);
  expect(JSON.parse(scoring.stdout)).toMatchObject({ status: "insufficient-data" });
  const invalid = command("scripts/prepare-survival-review.ts", "private-invalid-input");
  expect(invalid.status).toBe(1);
  expect(invalid.stdout).toBe("");
  expect(invalid.stderr).toBe("INVALID_MEMORY_SURVIVAL_REVIEW\n");
});
