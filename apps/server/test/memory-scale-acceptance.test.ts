import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { buildMemoryBenchmark } from "../scripts/memory-benchmark.js";
import { assessMemoryScale } from "../scripts/memory-scale-acceptance.js";

const dataset = buildMemoryBenchmark();
const questions = dataset.projects[0]!.questions.slice(1, 4);
const methods = [
  "mnemic",
  "no-memory",
  "sliding-window",
  "vector-memory",
  "full-context",
  "mem0-style",
];

function writes(relevant: number, other: "neutral" | "noise" = "neutral") {
  return Array.from({ length: 10 }, (_, i) => ({
    id: `write-${i}`,
    label: i < relevant ? "relevant" : other,
  }));
}

function input(overflowIds: string[] = []) {
  return {
    schemaVersion: 1,
    datasetId: dataset.datasetId,
    generationModel: "offline-example",
    seed: 1,
    fullContextOverflowQuestionIds: overflowIds,
    runs: methods.map((method) => ({
      method,
      annotations: {
        schemaVersion: 1,
        writes: writes(10),
        questions: questions
          .filter(({ id }) => method !== "full-context" || !overflowIds.includes(id))
          .map(({ id, kind, gold }) => ({
            id,
            kind,
            expected: gold.expected,
            observed: gold.expected === "abstain" ? "abstain" : "correct",
            staleFactIds: gold.staleFactIds,
            recalledFactIds: ["fresh-example"],
          })),
      },
      totalTokens: (method === "full-context" ? "18014398509481986" : "9007199254740993") as
        string | null,
      estimatedCost: null,
    })),
  };
}

function run(data: ReturnType<typeof input>, method: string) {
  return data.runs.find((entry) => entry.method === method)!;
}

it("accepts the exact 5-point quality gap and 50% token budget without rounding", () => {
  const data = input();
  run(data, "mnemic").annotations.writes = writes(7);
  expect(assessMemoryScale(data)).toMatchObject({
    regime: "fits",
    status: "pass",
    quality: {
      status: "pass",
      baselineMethod: "full-context",
      observedPercentagePoints: 5,
      shortfallPercentagePoints: 0,
    },
    tokens: { status: "pass", maximumTotalTokens: "9007199254740993", excessTokens: "0" },
  });
});

it("reports a one-token excess beyond tenable integer precision", () => {
  const data = input();
  run(data, "mnemic").totalTokens = "9007199254740994";
  expect(assessMemoryScale(data)).toMatchObject({
    regime: "fits",
    status: "fail",
    quality: { status: "pass" },
    tokens: { status: "fail", excessTokens: "1" },
  });
});

it("explains a fitting loss with signed contributions while keeping the absolute acceptance gap", () => {
  const data = input();
  const m = run(data, "mnemic").annotations;
  m.writes = writes(7, "noise");
  m.questions[0]!.observed = "incorrect";
  m.questions[0]!.recalledFactIds = ["fresh-1", "fresh-2", ...m.questions[0]!.staleFactIds];
  run(data, "full-context").annotations.questions[1]!.observed = "incorrect";
  const { quality } = assessMemoryScale(data);
  expect(quality).toMatchObject({
    status: "fail",
    baselineMethod: "full-context",
    observedPercentagePoints: 80 / 6,
    metricGaps: [
      {
        metric: "writePrecision",
        advantagePercentagePoints: -30,
        meanContributionPercentagePoints: -5,
      },
      {
        metric: "noiseRate",
        mnemic: { numerator: 3, denominator: 10, value: 0.3 },
        baseline: { numerator: 0, denominator: 10, value: 0 },
        advantagePercentagePoints: -30,
        meanContributionPercentagePoints: -5,
      },
      { metric: "conflictResolutionAccuracy", advantagePercentagePoints: -100 },
      { metric: "temporalAccuracy", advantagePercentagePoints: 100 },
      {
        metric: "staleRecallRate",
        mnemic: { numerator: 1, denominator: 5 },
        baseline: { numerator: 0, denominator: 3 },
        advantagePercentagePoints: -20,
      },
      { metric: "abstentionAccuracy", advantagePercentagePoints: 0 },
    ],
  });
  const signedMean = quality!.metricGaps!.reduce(
    (sum, row) => sum + row.meanContributionPercentagePoints!,
    0,
  );
  expect(signedMean).toBeCloseTo(-quality!.observedPercentagePoints!, 12);
});

it("compares pooled stale counts instead of averaging per-question rates", () => {
  const data = input();
  const full = run(data, "full-context").annotations;
  full.questions[0]!.recalledFactIds = [...full.questions[0]!.staleFactIds];
  const row = assessMemoryScale(data).quality?.metricGaps?.find(
    (gap) => gap.metric === "staleRecallRate",
  );
  expect(row).toMatchObject({
    advantagePercentagePoints: 100 / 3,
    meanContributionPercentagePoints: 100 / 18,
  });
});

it("retains measured differences without imputing missing rates or a partial mean", () => {
  const data = input();
  run(data, "full-context").annotations.writes = [];
  run(data, "mnemic").annotations.questions[0]!.observed = "incorrect";
  const quality = assessMemoryScale(data).quality;
  expect(quality?.status).toBe("insufficient-data");
  expect(quality?.metricGaps?.[0]).toEqual({
    metric: "writePrecision",
    mnemic: { numerator: 10, denominator: 10, value: 1 },
    baseline: { numerator: 0, denominator: 0, value: null },
    advantagePercentagePoints: null,
    meanContributionPercentagePoints: null,
  });
  expect(quality?.metricGaps?.[2]?.advantagePercentagePoints).toBe(-100);
  expect(quality?.metricGaps?.map((gap) => gap.meanContributionPercentagePoints)).toEqual(
    Array(6).fill(null),
  );
});

it("uses the strongest overflow baseline and only its overflow question metrics", () => {
  const data = input(questions.map(({ id }) => id));
  for (const method of methods.slice(1)) run(data, method).annotations.writes = writes(0, "noise");
  const best = run(data, "mem0-style").annotations;
  best.writes = writes(10);
  best.questions[0]!.observed = "incorrect";
  expect(assessMemoryScale(data).quality).toMatchObject({
    baselineMethod: "mem0-style",
    status: "pass",
    observedPercentagePoints: 100 / 6,
    metricGaps: expect.arrayContaining([
      expect.objectContaining({
        metric: "conflictResolutionAccuracy",
        advantagePercentagePoints: 100,
        meanContributionPercentagePoints: 100 / 6,
      }),
    ]),
  });
  run(data, "vector-memory").annotations.writes = [];
  expect(assessMemoryScale(data).quality?.metricGaps).toBeNull();
});

it("inverts noise and stale recall and uses an absolute gap for fitting runs", () => {
  const data = input();
  const full = run(data, "full-context");
  full.annotations.writes = writes(7, "noise");
  full.annotations.questions[0]!.recalledFactIds = [...full.annotations.questions[0]!.staleFactIds];
  expect(assessMemoryScale(data)).toMatchObject({
    regime: "fits",
    status: "fail",
    quality: {
      status: "fail",
      observedPercentagePoints: 140 / 9,
      shortfallPercentagePoints: 95 / 9,
    },
  });
});

it("leaves quality unassessed when required denominators are absent", () => {
  const data = input();
  run(data, "full-context").annotations.writes = [];
  const report = assessMemoryScale(data);
  expect(report).toMatchObject({
    status: "insufficient-data",
    quality: { status: "insufficient-data", observedPercentagePoints: null },
    tokens: { status: "pass" },
  });
  expect(report.quality?.scores).toContainEqual({
    method: "full-context",
    scorePercent: null,
    missingMetrics: ["writePrecision", "noiseRate"],
  });
});

it.each([null, "0"])("keeps absent or zero full-context token counts unassessed (%j)", (total) => {
  const data = input();
  run(data, "full-context").totalTokens = total;
  expect(assessMemoryScale(data)).toMatchObject({
    status: "insufficient-data",
    quality: { status: "pass" },
    tokens: { status: "insufficient-data", maximumTotalTokens: null, excessTokens: null },
  });
});

it("accepts a 10-point lead over the strongest remaining baseline on the overflowing cohort", () => {
  const data = input(questions.map(({ id }) => id));
  for (const method of methods.slice(1)) run(data, method).annotations.writes = writes(1);
  run(data, "vector-memory").annotations.writes = writes(4);
  expect(assessMemoryScale(data)).toMatchObject({
    regime: "overflows",
    status: "pass",
    tokens: null,
    quality: {
      status: "pass",
      baselineMethod: "vector-memory",
      thresholdPercentagePoints: 10,
      observedPercentagePoints: 10,
      shortfallPercentagePoints: 0,
    },
  });
});

it("keeps an incomplete eligible method from establishing the strongest baseline", () => {
  const data = input(questions.map(({ id }) => id));
  run(data, "mem0-style").annotations.writes = [];
  expect(assessMemoryScale(data)).toMatchObject({
    regime: "overflows",
    status: "insufficient-data",
    quality: { status: "insufficient-data", baselineMethod: null },
  });
});

it("preserves a negative lead and its shortfall when a baseline wins", () => {
  const data = input(questions.map(({ id }) => id));
  run(data, "mnemic").annotations.writes = writes(4);
  expect(assessMemoryScale(data)).toMatchObject({
    regime: "overflows",
    status: "fail",
    quality: {
      status: "fail",
      baselineMethod: "no-memory",
      observedPercentagePoints: -10,
      shortfallPercentagePoints: 20,
    },
  });
});

it("returns both question sets without reusing whole-run metrics for mixed cohorts", () => {
  const id = questions[0]!.id;
  expect(assessMemoryScale(input([id]))).toMatchObject({
    regime: "mixed",
    status: "insufficient-data",
    reason: "mixed-cohorts",
    quality: null,
    tokens: null,
    overflowQuestionIds: [id],
    fittingQuestionIds: questions.slice(1).map(({ id }) => id),
  });
});

it("separates answer misses from abstention errors and orders evidence by canonical question ID", () => {
  const data = input();
  const m = run(data, "mnemic").annotations;
  m.writes = writes(8);
  m.writes[9]!.label = "noise";
  m.questions[0]!.observed = "incorrect";
  m.questions[1]!.observed = "abstain";
  m.questions[2]!.observed = "incorrect";
  m.questions[0]!.recalledFactIds = ["database-initial", "private-context"];
  m.questions[2]!.recalledFactIds = ["database-initial", "database-replacement", "private-context"];
  const full = run(data, "full-context").annotations;
  full.questions[0]!.observed = "abstain";
  full.writes = [];
  const report = assessMemoryScale(data);
  expect(report.quality?.methodDiagnostics).toEqual([
    {
      method: "mnemic",
      writeCounts: { relevant: 8, neutral: 1, noise: 1 },
      missedConflictIds: ["database-after-correction"],
      missedTemporalIds: ["database-historical"],
      unexpectedAbstentionIds: ["database-historical"],
      unexpectedAnswerIds: ["database-after-deletion"],
      staleRecalls: [
        { questionId: "database-after-correction", stale: 1, recalled: 2 },
        { questionId: "database-after-deletion", stale: 2, recalled: 3 },
      ],
    },
    {
      method: "full-context",
      writeCounts: { relevant: 0, neutral: 0, noise: 0 },
      missedConflictIds: ["database-after-correction"],
      missedTemporalIds: [],
      unexpectedAbstentionIds: ["database-after-correction"],
      unexpectedAnswerIds: [],
      staleRecalls: [],
    },
  ]);
  data.runs.reverse();
  for (const entry of data.runs) entry.annotations.questions.reverse();
  expect(assessMemoryScale(data)).toEqual(report);
});

it("keeps diagnostics for all eligible overflow methods even without a rankable baseline", () => {
  const data = input(questions.map(({ id }) => id));
  run(data, "no-memory").annotations.writes = [];
  run(data, "vector-memory").annotations.questions[1]!.observed = "incorrect";
  const { quality } = assessMemoryScale(data);
  expect(quality?.baselineMethod).toBeNull();
  expect(quality?.methodDiagnostics.map((d) => d.method)).toEqual(
    methods.filter((method) => method !== "full-context"),
  );
  expect(quality?.methodDiagnostics.find((d) => d.method === "vector-memory")).toMatchObject({
    missedTemporalIds: ["database-historical"],
    unexpectedAbstentionIds: [],
    unexpectedAnswerIds: [],
  });
  expect(quality?.methodDiagnostics[0]?.missedTemporalIds).toEqual([]);
});

it("emits only aggregate counts and frozen question IDs for diagnostics through the CLI", () => {
  const data = input();
  const m = run(data, "mnemic").annotations;
  m.writes[0]!.id = "private-write-label";
  m.questions[0]!.recalledFactIds = ["database-initial", "private-fact-label"];
  const result = execute(JSON.stringify(data));
  expect(result.status).toBe(0);
  expect(result.stderr).toBe("");
  expect(JSON.parse(result.stdout).quality.methodDiagnostics[0].staleRecalls).toEqual([
    { questionId: "database-after-correction", stale: 1, recalled: 2 },
  ]);
  expect(result.stdout).not.toMatch(/private-|database-initial|recalledFactIds|staleFactIds/);
  m.questions[0]!.staleFactIds = [];
  const forged = execute(JSON.stringify(data));
  expect(forged.status).toBe(1);
  expect(forged.stdout).toBe("");
  expect(forged.stderr).toBe("INVALID_MEMORY_SCALE_COMPARISON\n");
});

function execute(input: string) {
  return spawnSync(process.execPath, ["--import", "tsx", "scripts/assess-memory-scale.ts"], {
    cwd: fileURLToPath(new URL("..", import.meta.url)),
    input,
    encoding: "utf8",
    timeout: 10_000,
  });
}

it("runs the acceptance CLI and emits a sanitized error for invalid input", () => {
  const good = execute(JSON.stringify(input()));
  expect(good.status).toBe(0);
  expect(JSON.parse(good.stdout)).toMatchObject({ status: "pass", datasetId: dataset.datasetId });
  const bad = execute("private-input");
  expect(bad.status).toBe(1);
  expect(bad.stdout).toBe("");
  expect(bad.stderr).toBe("INVALID_MEMORY_SCALE_COMPARISON\n");
});

it("bounds a fitting comparison without turning missing writes into measured scores", () => {
  const data = input();
  run(data, "full-context").annotations.writes = [];
  const result = execute(JSON.stringify(data));
  expect(result.status).toBe(0);
  expect(JSON.parse(result.stdout)).toMatchObject({
    status: "insufficient-data",
    quality: {
      status: "insufficient-data",
      observedPercentagePoints: null,
      shortfallPercentagePoints: null,
      sensitivity: {
        scoreRanges: [
          { method: "mnemic", minPercent: 100, maxPercent: 100 },
          { method: "full-context", minPercent: 400 / 6, maxPercent: 100 },
        ],
        comparisonPercentagePoints: { min: 0, max: 200 / 6 },
        shortfallPercentagePoints: { min: 0, max: 170 / 6 },
      },
    },
  });
});

it("takes the absolute gap after checking whether the intervals overlap", () => {
  const data = input();
  // Mnemic scores 5.7 out of six. Full context could score anywhere from five to six.
  run(data, "mnemic").annotations.writes = writes(7);
  for (const q of run(data, "full-context").annotations.questions) q.recalledFactIds = [];
  expect(assessMemoryScale(data).quality).toMatchObject({
    sensitivity: {
      comparisonPercentagePoints: { min: 0, max: 70 / 6 },
      shortfallPercentagePoints: { min: 0, max: 40 / 6 },
    },
  });
});

it.each(["mnemic", "full-context"])(
  "keeps the exact five-point boundary with missing recall for %s",
  (method) => {
    const data = input();
    const side = run(data, method).annotations;
    side.writes = writes(7);
    for (const q of side.questions) q.recalledFactIds = [];
    expect(assessMemoryScale(data).quality).toMatchObject({
      status: "insufficient-data",
      sensitivity: {
        comparisonPercentagePoints: { min: 5, max: 130 / 6 },
        shortfallPercentagePoints: { min: 0, max: 100 / 6 },
      },
    });
  },
);

it("keeps a guaranteed fitting shortfall diagnostic separate from the observed decision", () => {
  const data = input();
  const side = run(data, "mnemic").annotations;
  side.writes = writes(0, "noise");
  for (const q of side.questions) q.recalledFactIds = [];
  expect(assessMemoryScale(data)).toMatchObject({
    status: "insufficient-data",
    quality: {
      sensitivity: {
        comparisonPercentagePoints: { min: 200 / 6, max: 50 },
        shortfallPercentagePoints: { min: 170 / 6, max: 45 },
      },
    },
  });
});

it("bounds the signed overflow lead against different strongest endpoints without ranking incomplete methods", () => {
  const data = input(questions.map(({ id }) => id));
  for (const q of run(data, "mnemic").annotations.questions) q.recalledFactIds = [];
  // The strongest lower bound is 5.4 (vector), the strongest upper bound is 6 (no memory).
  run(data, "no-memory").annotations.writes = [];
  run(data, "vector-memory").annotations.writes = writes(4);
  for (const id of ["sliding-window", "mem0-style"])
    run(data, id).annotations.writes = writes(0, "noise");
  const report = assessMemoryScale(data);
  expect(report).toMatchObject({
    status: "insufficient-data",
    quality: {
      baselineMethod: null,
      metricGaps: null,
      sensitivity: {
        scoreRanges: [
          { method: "mnemic", minPercent: 500 / 6, maxPercent: 100 },
          { method: "no-memory", minPercent: 400 / 6, maxPercent: 100 },
          { method: "sliding-window", minPercent: 400 / 6, maxPercent: 400 / 6 },
          { method: "vector-memory", minPercent: 90, maxPercent: 90 },
          { method: "mem0-style", minPercent: 400 / 6, maxPercent: 400 / 6 },
        ],
        comparisonPercentagePoints: { min: -100 / 6, max: 10 },
        shortfallPercentagePoints: { min: 0, max: 160 / 6 },
      },
    },
  });
  data.runs.reverse();
  expect(assessMemoryScale(data)).toEqual(report);
});

it("still reports the minimum overflow shortfall when an unrankable method cannot change the winner", () => {
  const data = input(questions.map(({ id }) => id));
  run(data, "no-memory").annotations.writes = [];
  run(data, "mnemic").annotations.writes = writes(4);
  expect(assessMemoryScale(data).quality).toMatchObject({
    status: "insufficient-data",
    baselineMethod: null,
    sensitivity: {
      comparisonPercentagePoints: { min: -10, max: -10 },
      shortfallPercentagePoints: { min: 20, max: 20 },
    },
  });
});

it("leaves complete comparisons unchanged even when token usage is unknown", () => {
  const data = input();
  run(data, "full-context").totalTokens = null;
  expect(assessMemoryScale(data).quality).not.toHaveProperty("sensitivity");
  expect(assessMemoryScale(input(questions.map((q) => q.id))).quality).not.toHaveProperty(
    "sensitivity",
  );
});
