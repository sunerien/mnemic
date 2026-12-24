import { expect, it } from "vitest";
import { compareSurvivalAblation } from "../scripts/survival-ablation.js";
import { scoreSurvivalBatch } from "../scripts/survival-batch.js";
import { compareSurvivalMatrix } from "../scripts/survival-matrix.js";
import { prepareSurvivalReview, scoreSurvivalPair } from "../scripts/survival-pair-scoring.js";
import { planSurvivalRun } from "../scripts/survival-preflight.js";
import { projects, submission, uuid } from "./fixtures/survival-submission.js";

const options = {
  generationModel: "chat",
  extractionModel: "extract",
  embeddingModel: "embed",
  topK: 1,
  seed: 42,
  inputTokenBudget: 50,
};

it.each(["read", "write"])(
  "plans the %s experiment with unchanged vector settings",
  (resolutionExperiment) => {
    const plan = planSurvivalRun({ options: { ...options, resolutionExperiment } });
    expect(plan.options).toEqual({ ...options, resolutionExperiment });
    expect(plan.calls).toEqual(planSurvivalRun({ options }).calls);
    expect(() =>
      planSurvivalRun({
        options: {
          ...options,
          resolutionExperiment,
          mnemicFlagOverrides: { read_time_reinforcement: true },
        },
      }),
    ).toThrow("INVALID_BENCHMARK_RESOLUTION_FLAGS");
  },
);

function arm(read: boolean, index = 0) {
  const { pair, grades } = submission(index);
  pair.mnemicFlagsSnapshot.flags.read_time_resolution = read;
  const project = projects[index]!;
  const offset = (read ? 10000 : 20000) + index * 100;
  const rows = pair.rows.map((row, i) => ({
    ...row,
    mnemic: {
      ...row.mnemic,
      projectId: uuid(offset),
      traceId: uuid(offset + 1 + i),
      beliefVersionIds: [uuid(offset + 10)],
      sourceEvidenceIds: [project.sessions[read ? 6 : 24]!.messages[0].id],
      retrievalAbstained: false,
      ...(read
        ? {
            replay:
              i >= 6
                ? []
                : [
                    {
                      anchorVersionId: uuid(offset + 10),
                      observationId: uuid(offset + 11),
                      sourceEvidenceId: project.sessions[24]!.messages[0].id,
                    },
                  ],
          }
        : {}),
    },
  }));
  for (const grade of grades) if (grade.method === "mnemic") grade.outcome = "incorrect";
  return { pair: { ...pair, resolutionProfile: "rrf-v1", rows }, grades };
}

it("uses delivered evidence for gold coverage and never restores an anchor after retraction", () => {
  const draft = arm(true);
  const review = prepareSurvivalReview(draft.pair);
  expect(review.pair).toMatchObject(draft.pair);
  const report = scoreSurvivalPair({ ...review, grades: draft.grades });
  expect(report).toMatchObject({ resolutionProfile: "rrf-v1" });
  const current = report.questionReviews[2]!;
  expect(current.mnemic).toMatchObject({
    sourceEvidenceIds: ["database-s7-message"],
    replay: draft.pair.rows[2]!.mnemic.replay,
    selectedGoldEvidenceIds: ["database-s25-message"],
  });
  expect(report.questionReviews[6]!.mnemic).toMatchObject({
    replay: [],
    selectedGoldEvidenceIds: [],
    missingGoldEvidenceIds: ["database-s7-message"],
    retrievalAbstained: false,
  });
  expect(report.checkpoints[0]!.diagnostics.missesByGoldCoverage.mnemic.complete).toEqual([
    current.questionId,
  ]);
  expect(report.checkpoints[2]!.diagnostics.missesByGoldCoverage.mnemic.none).toHaveLength(3);
  expect(JSON.stringify(report)).not.toContain("private-answer");
});

it("uses replayed evidence for both endpoints of a lost current-choice answer", () => {
  const draft = arm(true);
  draft.grades[4]!.outcome = "correct";
  const report = scoreSurvivalPair(draft);
  expect(report.transitions[1]!.mnemic.losses).toEqual([
    {
      fromQuestionId: draft.pair.rows[2]!.questionId,
      toQuestionId: draft.pair.rows[8]!.questionId,
      fromCoverage: "complete",
      toCoverage: "none",
    },
  ]);
});

it("compares delivered replay coverage across single, batch and matrix arms", async () => {
  const control = arm(false);
  const variant = arm(true);
  const first = variant.pair.rows[0]!.questionId;
  const changed = variant.pair.rows[7]!.questionId;
  const current = variant.pair.rows[8]!.questionId;
  variant.grades[0]!.outcome = "correct";
  const pair = compareSurvivalAblation({ control, variant });
  const batch = compareSurvivalAblation({ control: [control], variant: [variant] });
  const matrix = await compareSurvivalMatrix([control, variant]);
  // The anchor matches session 7, but replay delivers session 25.
  const expected = [
    [
      {
        questionId: first,
        control: { outcome: "incorrect", goldCoverage: "none" },
        variant: { outcome: "correct", goldCoverage: "none" },
      },
    ],
    [],
    [
      {
        questionId: changed,
        control: { outcome: "incorrect", goldCoverage: "partial" },
        variant: { outcome: "incorrect", goldCoverage: "none" },
      },
      {
        questionId: current,
        control: { outcome: "incorrect", goldCoverage: "complete" },
        variant: { outcome: "incorrect", goldCoverage: "none" },
      },
    ],
  ];
  for (const report of [pair, batch]) {
    expect(report.checkpoints.map((row) => row.probeChanges)).toEqual(expected);
  }
  expect(matrix.checkpoints.map((row) => row.variants[0]!.probeChanges)).toEqual(expected);
  expect(JSON.stringify([pair, batch, matrix])).not.toMatch(
    /01956fd4|database-s\d+-message|private-answer/,
  );
});

it("compares single and batched experiments and scopes the matrix to a common ranking profile", async () => {
  const control = [arm(false), arm(false, 1)];
  const variant = [arm(true), arm(true, 1)];
  variant[0]!.grades[4]!.outcome = "correct";
  const score = scoreSurvivalBatch(variant);
  expect(score).toMatchObject({
    resolutionProfile: "rrf-v1",
    mnemicFlags: { read_time_resolution: true },
  });
  expect(score).not.toHaveProperty("mnemicFlagsSnapshot");
  for (const input of [
    { control, variant },
    { control: control[0], variant: variant[0] },
  ]) {
    const report = compareSurvivalAblation(input);
    expect(report).toMatchObject({ flag: "read_time_resolution", resolutionProfile: "rrf-v1" });
    expect(report.checkpoints[0]!.gains).toEqual([variant[0]!.pair.rows[2]!.questionId]);
  }
  const matrix = await compareSurvivalMatrix([control, variant.reverse()]);
  expect(matrix.settings).toMatchObject({ resolutionProfile: "rrf-v1" });
  expect(matrix.variants[0]!.flag).toBe("read_time_resolution");
  expect(matrix.checkpoints[0]!.variants[0]!.contributionPercentagePoints).toBeCloseTo(100 / 6);
  expect(matrix.unsupportedFlags).toContain("read_time_reinforcement");
  expect(matrix.unsupportedFlags).not.toContain("read_time_resolution");
  expect(matrix.missingFlags).not.toContain("read_time_reinforcement");
});

type Draft = ReturnType<typeof arm>;
it.each<[string, (draft: Draft) => void]>([
  ["missing profile", ({ pair }) => Reflect.deleteProperty(pair, "resolutionProfile")],
  ["unknown profile", ({ pair }) => (pair.resolutionProfile = "other")],
  ["missing snapshot", ({ pair }) => Reflect.deleteProperty(pair, "mnemicFlagsSnapshot")],
  ["reranking", ({ pair }) => (pair.mnemicFlagsSnapshot.flags.reranker = true)],
  ["missing decay profile", ({ pair }) => (pair.mnemicFlagsSnapshot.flags.decay = true)],
  [
    "decay without RRF",
    ({ pair }) => {
      Reflect.deleteProperty(pair, "resolutionProfile");
      pair.mnemicFlagsSnapshot.flags.read_time_resolution = false;
      pair.mnemicFlagsSnapshot.flags.decay = true;
      for (const row of pair.rows) Reflect.deleteProperty(row.mnemic, "replay");
      Object.assign(pair, { decayProfile: "idle-30d-v1" });
    },
  ],
  ["profile without decay", ({ pair }) => Object.assign(pair, { decayProfile: "idle-30d-v1" })],
  [
    "unknown decay profile",
    ({ pair }) => {
      pair.mnemicFlagsSnapshot.flags.decay = true;
      Object.assign(pair, { decayProfile: "other" });
    },
  ],
  [
    "more than five anchors",
    ({ pair }) => {
      const { beliefVersionIds, sourceEvidenceIds } = pair.rows[0]!.mnemic;
      for (let i = 0; i < 5; i++) {
        beliefVersionIds.push(uuid(600 + i));
        sourceEvidenceIds.push(sourceEvidenceIds[0]!);
      }
    },
  ],
  ["reinforcement", ({ pair }) => (pair.mnemicFlagsSnapshot.flags.read_time_reinforcement = true)],
  ["missing replay", ({ pair }) => Reflect.deleteProperty(pair.rows[0]!.mnemic, "replay")],
  [
    "write arm with replay",
    ({ pair }) => (pair.mnemicFlagsSnapshot.flags.read_time_resolution = false),
  ],
  ["anchor mismatch", ({ pair }) => (pair.rows[0]!.mnemic.replay![0]!.anchorVersionId = uuid(45))],
  [
    "duplicate anchor",
    ({ pair }) => pair.rows[0]!.mnemic.replay!.push(pair.rows[0]!.mnemic.replay![0]!),
  ],
  [
    "unexpected data",
    ({ pair }) => Object.assign(pair.rows[0]!.mnemic.replay![0]!, { value: "private" }),
  ],
  [
    "future source",
    ({ pair }) => (pair.rows[0]!.mnemic.replay![0]!.sourceEvidenceId = "database-s51-message"),
  ],
  [
    "source before anchor",
    ({ pair }) => (pair.rows[0]!.mnemic.replay![0]!.sourceEvidenceId = "database-s6-message"),
  ],
  [
    "foreign source",
    ({ pair }) =>
      (pair.rows[0]!.mnemic.replay![0]!.sourceEvidenceId = "package-manager-s25-message"),
  ],
  [
    "observation remapped",
    ({ pair }) => (pair.rows[1]!.mnemic.replay![0]!.sourceEvidenceId = "database-s20-message"),
  ],
  ["source remapped", ({ pair }) => (pair.rows[1]!.mnemic.replay![0]!.observationId = uuid(42))],
  [
    "anchor remapped",
    ({ pair }) => (pair.rows[1]!.mnemic.sourceEvidenceIds = ["database-s20-message"]),
  ],
  ["shared trace", ({ pair }) => (pair.rows[1]!.mnemic.traceId = pair.rows[0]!.mnemic.traceId)],
  ["split project", ({ pair }) => (pair.rows[1]!.mnemic.projectId = uuid(501))],
  ["contradictory abstention", ({ pair }) => (pair.rows[0]!.mnemic.retrievalAbstained = true)],
])("rejects %s during review, scoring and batch aggregation", (_label, mutate) => {
  const draft = arm(true);
  mutate(draft);
  expect(() => prepareSurvivalReview(draft.pair)).toThrow();
  expect(() => scoreSurvivalPair(draft)).toThrow();
  expect(() => scoreSurvivalBatch([draft])).toThrow();
});

it("rejects replay fields in legacy submissions instead of stripping them", () => {
  const draft = submission(0);
  Object.assign(draft.pair.rows[0]!.mnemic, { replay: [] });
  expect(() => scoreSurvivalPair(draft)).toThrow();
  expect(() => scoreSurvivalBatch([draft])).toThrow();
});

it("rejects unmatched controls and reused projects", async () => {
  const variant = arm(true);
  for (const control of [submission(0), arm(false)]) {
    if ("resolutionProfile" in control.pair)
      for (const row of control.pair.rows)
        row.mnemic.projectId = variant.pair.rows[0]!.mnemic.projectId;
    expect(() => compareSurvivalAblation({ control, variant })).toThrow();
    await expect(compareSurvivalMatrix([control, variant])).rejects.toThrow();
  }
});

it("keeps observation IDs independent across read arms even when other IDs are fresh", async () => {
  const control = arm(true);
  const variant = arm(true);
  variant.pair.mnemicFlagsSnapshot.flags.memory_gate = false;
  for (const [i, { mnemic }] of variant.pair.rows.entries()) {
    mnemic.projectId = uuid(800);
    mnemic.traceId = uuid(801 + i);
    mnemic.beliefVersionIds = [uuid(810)];
    for (const entry of mnemic.replay!) entry.anchorVersionId = uuid(810);
  }
  expect(() => compareSurvivalAblation({ control, variant })).toThrow(
    "INVALID_SURVIVAL_BATCH_OBSERVATION",
  );
  await expect(compareSurvivalMatrix([control, variant])).rejects.toThrow(
    "INVALID_SURVIVAL_BATCH_OBSERVATION",
  );
  for (const { mnemic } of variant.pair.rows)
    for (const entry of mnemic.replay!) entry.observationId = uuid(811);
  const report = await compareSurvivalMatrix([control, variant]);
  expect(report.variants[0]!.flag).toBe("memory_gate");
  expect(report.missingFlags).toContain("read_time_resolution");
});
