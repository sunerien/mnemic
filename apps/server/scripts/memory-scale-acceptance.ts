import type { z } from "zod";
import { scoreMemoryQuestionMetrics } from "./memory-metrics.js";
import { prepareMemoryComparison, type usageBreakdownSchema } from "./memory-run-comparison.js";

type Prepared = ReturnType<typeof prepareMemoryComparison>;
type Breakdown = z.infer<typeof usageBreakdownSchema>;
type Comparison = Prepared["comparison"];
type Row = Comparison["rows"][number];
type Status = "pass" | "fail" | "insufficient-data";
type Fraction = { numerator: bigint; denominator: bigint };

const metricNames = [
  "writePrecision",
  "noiseRate",
  "conflictResolutionAccuracy",
  "temporalAccuracy",
  "staleRecallRate",
  "abstentionAccuracy",
] as const;
type Metric = (typeof metricNames)[number];

function favorable(metrics: Row["metrics"], name: Metric): Fraction {
  const rate = metrics[name];
  const denominator = BigInt(rate.denominator);
  const numerator = BigInt(rate.numerator);
  return {
    denominator,
    numerator:
      name === "noiseRate" || name === "staleRecallRate" ? denominator - numerator : numerator,
  };
}

function score(method: Row["method"], metrics: Row["metrics"]) {
  let numerator = 0n;
  let denominator = 1n;
  const missingMetrics: Metric[] = [];
  for (const name of metricNames) {
    const rate = favorable(metrics, name);
    if (rate.denominator === 0n) {
      missingMetrics.push(name);
      continue;
    }
    numerator = numerator * rate.denominator + rate.numerator * denominator;
    denominator *= rate.denominator;
  }

  // Keep all six weights. A missing favorable term spans [0, 1] only for sensitivity.
  const lower = { numerator, denominator: denominator * BigInt(metricNames.length) };
  const upper = {
    numerator: numerator + BigInt(missingMetrics.length) * denominator,
    denominator: lower.denominator,
  };
  const mean = missingMetrics.length ? null : lower;
  return { method, mean, lower, upper, missingMetrics, metrics };
}

function percentage(numerator: bigint, denominator: bigint) {
  return Number(numerator * 100n) / Number(denominator);
}

function difference(a: Fraction, b: Fraction) {
  return a.numerator * b.denominator - b.numerator * a.denominator;
}

function metricGaps(mnemic: ReturnType<typeof score>, baseline: ReturnType<typeof score>) {
  return metricNames.map((metric) => {
    const a = favorable(mnemic.metrics, metric);
    const b = favorable(baseline.metrics, metric);
    const denominator = a.denominator * b.denominator;
    const gap = difference(a, b);
    return {
      metric,
      mnemic: mnemic.metrics[metric],
      baseline: baseline.metrics[metric],
      advantagePercentagePoints: denominator === 0n ? null : percentage(gap, denominator),
      // Keep the sign even when the fit check takes the absolute value of the mean.
      meanContributionPercentagePoints:
        mnemic.mean && baseline.mean
          ? percentage(gap, denominator * BigInt(metricNames.length))
          : null,
    };
  });
}

function methodDiagnostics(
  method: Row["method"],
  ids: readonly string[],
  byMethod: Prepared["byMethod"],
) {
  const { writes, questions } = byMethod.get(method)!.annotations;
  const writeCounts = { relevant: 0, neutral: 0, noise: 0 };
  for (const write of writes) writeCounts[write.label]++;

  const byId = new Map(questions.map((q) => [q.id, q]));
  const missedConflictIds: string[] = [];
  const missedTemporalIds: string[] = [];
  const unexpectedAbstentionIds: string[] = [];
  const unexpectedAnswerIds: string[] = [];
  const staleRecalls = [];
  for (const id of ids) {
    const question = byId.get(id)!;
    // A null single-question rate means this probe is outside that metric's population.
    const metrics = scoreMemoryQuestionMetrics([question]);
    if (metrics.conflictResolutionAccuracy.value === 0) missedConflictIds.push(id);
    if (metrics.temporalAccuracy.value === 0) missedTemporalIds.push(id);
    if (metrics.abstentionAccuracy.value === 0) {
      if (question.observed === "abstain") unexpectedAbstentionIds.push(id);
      else unexpectedAnswerIds.push(id);
    }
    const { numerator: stale, denominator: recalled } = metrics.staleRecallRate;
    if (stale) staleRecalls.push({ questionId: id, stale, recalled });
  }
  return {
    method,
    writeCounts,
    missedConflictIds,
    missedTemporalIds,
    unexpectedAbstentionIds,
    unexpectedAnswerIds,
    staleRecalls,
  };
}

function compareQuality(a: Fraction, b: Fraction, isFit: boolean, thresholdPoints: number) {
  const denominator = a.denominator * b.denominator;
  const signedGap = difference(a, b);
  const gap = isFit && signedGap < 0n ? -signedGap : signedGap;
  const threshold = BigInt(thresholdPoints) * denominator;
  const shortfall = isFit ? gap * 100n - threshold : threshold - gap * 100n;
  return {
    status: shortfall > 0n ? ("fail" as const) : ("pass" as const),
    observedPercentagePoints: percentage(gap, denominator),
    shortfallPercentagePoints: Number(shortfall > 0n ? shortfall : 0n) / Number(denominator),
  };
}

function qualitySensitivity(scores: ReturnType<typeof score>[], isFit: boolean, threshold: number) {
  // The comparison validator guarantees Mnemic followed by one or four eligible baselines.
  const mnemic = scores[0]!;
  const baselines = scores.slice(1);
  function strongest(endpoint: "lower" | "upper") {
    return baselines.map((b) => b[endpoint]).reduce((a, b) => (difference(a, b) >= 0n ? a : b));
  }

  // The strongest competitor can change as unmeasured rates vary.
  const lower = strongest("lower");
  const upper = strongest("upper");
  const left = compareQuality(mnemic.lower, upper, isFit, threshold);
  const right = compareQuality(mnemic.upper, lower, isFit, threshold);
  // An absolute gap can reach zero inside the interval, even if both endpoints miss.
  const overlap =
    isFit && difference(mnemic.lower, upper) <= 0n && difference(mnemic.upper, lower) >= 0n;
  function range(a: number, b: number) {
    return { min: overlap ? 0 : Math.min(a, b), max: Math.max(a, b) };
  }
  return {
    scoreRanges: scores.map(({ method, lower, upper }) => ({
      method,
      minPercent: percentage(lower.numerator, lower.denominator),
      maxPercent: percentage(upper.numerator, upper.denominator),
    })),
    comparisonPercentagePoints: range(
      left.observedPercentagePoints,
      right.observedPercentagePoints,
    ),
    shortfallPercentagePoints: range(
      left.shortfallPercentagePoints,
      right.shortfallPercentagePoints,
    ),
  };
}

function assessQuality({ comparison: report, byMethod }: Prepared, regime: "fits" | "overflows") {
  const isFit = regime === "fits";
  const ids = report.fullContextOverflow?.questionIds ?? report.questionIds;
  const selected = report.rows.filter(({ method }) =>
    isFit ? method === "mnemic" || method === "full-context" : method !== "full-context",
  );
  const scores = selected.map(({ method, metrics }) => {
    const overflow = report.fullContextOverflow?.rows.find((row) => row.method === method);
    return score(method, { ...metrics, ...overflow?.metrics });
  });
  const [mnemic, ...baselines] = scores;
  const baseline = isFit
    ? baselines[0]
    : baselines.every(({ mean }) => mean !== null)
      ? baselines.reduce((best, current) =>
          difference(current.mean!, best.mean!) > 0n ? current : best,
        )
      : undefined;
  const thresholdPercentagePoints = isFit ? 5 : 10;
  const base = {
    comparison: isFit ? "absolute-gap-at-most" : "advantage-at-least",
    baselineMethod: baseline?.method ?? null,
    metricGaps: mnemic && baseline ? metricGaps(mnemic, baseline) : null,
    methodDiagnostics: selected.map(({ method }) => methodDiagnostics(method, ids, byMethod)),
    thresholdPercentagePoints,
    scores: scores.map(({ method, mean, missingMetrics }) => ({
      method,
      scorePercent: mean && percentage(mean.numerator, mean.denominator),
      missingMetrics,
    })),
  };

  if (!mnemic?.mean || !baseline?.mean) {
    return {
      ...base,
      status: "insufficient-data" as const,
      observedPercentagePoints: null,
      shortfallPercentagePoints: null,
      sensitivity: qualitySensitivity(scores, isFit, thresholdPercentagePoints),
    };
  }

  return {
    ...base,
    ...compareQuality(mnemic.mean, baseline.mean, isFit, thresholdPercentagePoints),
  };
}

// Allocate the cap to answers first to show whether reducing memory work
// alone could close the gap with answer usage held fixed.
function stageDiagnostics(maximum: bigint, breakdown?: Breakdown) {
  if (breakdown?.answers.totalTokens == null || breakdown.memory?.totalTokens == null) return;
  const answers = BigInt(breakdown.answers.totalTokens);
  const memory = BigInt(breakdown.memory.totalTokens);
  const allowance = maximum > answers ? maximum - answers : 0n;
  return {
    answerExcessTokens: (answers > maximum ? answers - maximum : 0n).toString(),
    memoryAllowanceTokens: allowance.toString(),
    memoryExcessTokens: (memory > allowance ? memory - allowance : 0n).toString(),
    unusedTokens: (allowance > memory ? allowance - memory : 0n).toString(),
  };
}

function assessTokens(rows: readonly Row[], breakdown?: Breakdown) {
  const mnemicTotalTokens = rows.find(({ method }) => method === "mnemic")!.totalTokens;
  const fullContextTotalTokens = rows.find(({ method }) => method === "full-context")!.totalTokens;
  const base = { maximumSharePercent: 50, mnemicTotalTokens, fullContextTotalTokens };
  if (
    mnemicTotalTokens === null ||
    fullContextTotalTokens === null ||
    BigInt(fullContextTotalTokens) === 0n
  ) {
    return {
      ...base,
      status: "insufficient-data" as const,
      maximumTotalTokens: null,
      excessTokens: null,
    };
  }
  const maximum = BigInt(fullContextTotalTokens) / 2n;
  const excess = BigInt(mnemicTotalTokens) - maximum;
  const diagnostics = stageDiagnostics(maximum, breakdown);
  return {
    ...base,
    status: excess > 0n ? ("fail" as const) : ("pass" as const),
    maximumTotalTokens: maximum.toString(),
    excessTokens: (excess > 0n ? excess : 0n).toString(),
    ...(diagnostics && { stageDiagnostics: diagnostics }),
  };
}

export function assessMemoryScale(input: unknown) {
  return assessPreparedScale(prepareMemoryComparison(input));
}

export function assessPreparedScale(prepared: Prepared, breakdown?: Breakdown) {
  const { comparison } = prepared;
  const { schemaVersion, datasetId, generationModel, seed, questionIds, fullContextOverflow } =
    comparison;
  const base = {
    schemaVersion,
    datasetId,
    generationModel,
    seed,
    fittingQuestionIds: questionIds,
    overflowQuestionIds: fullContextOverflow?.questionIds ?? [],
  };
  if (questionIds.length > 0 && fullContextOverflow) {
    return {
      ...base,
      regime: "mixed",
      status: "insufficient-data",
      reason: "mixed-cohorts",
      quality: null,
      tokens: null,
    } as const;
  }

  const regime = fullContextOverflow ? "overflows" : "fits";
  const quality = assessQuality(prepared, regime);
  const tokens = regime === "fits" ? assessTokens(comparison.rows, breakdown) : null;
  const checks = tokens ? [quality.status, tokens.status] : [quality.status];
  const status: Status = checks.includes("fail")
    ? "fail"
    : checks.includes("insufficient-data")
      ? "insufficient-data"
      : "pass";
  return { ...base, regime, status, quality, tokens };
}
