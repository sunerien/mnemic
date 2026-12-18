import { compareMemoryRuns } from "./memory-run-comparison.js";

type Comparison = ReturnType<typeof compareMemoryRuns>;
type Row = Comparison["rows"][number];
type Status = "pass" | "fail" | "insufficient-data";
type Fraction = { numerator: bigint; denominator: bigint };

const names = [
  "writePrecision",
  "noiseRate",
  "conflictResolutionAccuracy",
  "temporalAccuracy",
  "staleRecallRate",
  "abstentionAccuracy",
] as const;
type Metric = (typeof names)[number];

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
  for (const name of names) {
    const rate = favorable(metrics, name);
    if (rate.denominator === 0n) {
      missingMetrics.push(name);
      continue;
    }
    numerator = numerator * rate.denominator + rate.numerator * denominator;
    denominator *= rate.denominator;
  }

  const mean = missingMetrics.length
    ? null
    : { numerator, denominator: denominator * BigInt(names.length) };
  return { method, mean, missingMetrics, metrics };
}

function percentage(numerator: bigint, denominator: bigint) {
  return Number(numerator * 100n) / Number(denominator);
}

function difference(a: Fraction, b: Fraction) {
  return a.numerator * b.denominator - b.numerator * a.denominator;
}

function metricGaps(mnemic: ReturnType<typeof score>, baseline: ReturnType<typeof score>) {
  return names.map((metric) => {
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
        mnemic.mean && baseline.mean ? percentage(gap, denominator * BigInt(names.length)) : null,
    };
  });
}

function assessQuality(report: Comparison, regime: "fits" | "overflows") {
  const isFit = regime === "fits";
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
    };
  }

  const denominator = mnemic.mean.denominator * baseline.mean.denominator;
  const signedGap = difference(mnemic.mean, baseline.mean);
  const gap = isFit && signedGap < 0n ? -signedGap : signedGap;
  const threshold = BigInt(thresholdPercentagePoints) * denominator;
  const shortfall = isFit ? gap * 100n - threshold : threshold - gap * 100n;
  return {
    ...base,
    status: shortfall > 0n ? ("fail" as const) : ("pass" as const),
    observedPercentagePoints: percentage(gap, denominator),
    shortfallPercentagePoints: Number(shortfall > 0n ? shortfall : 0n) / Number(denominator),
  };
}

function assessTokens(rows: readonly Row[]) {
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
  return {
    ...base,
    status: excess > 0n ? ("fail" as const) : ("pass" as const),
    maximumTotalTokens: maximum.toString(),
    excessTokens: (excess > 0n ? excess : 0n).toString(),
  };
}

export function assessMemoryScale(input: unknown) {
  const comparison = compareMemoryRuns(input);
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
  const quality = assessQuality(comparison, regime);
  const tokens = regime === "fits" ? assessTokens(comparison.rows) : null;
  const checks = tokens ? [quality.status, tokens.status] : [quality.status];
  const status: Status = checks.includes("fail")
    ? "fail"
    : checks.includes("insufficient-data")
      ? "insufficient-data"
      : "pass";
  return { ...base, regime, status, quality, tokens };
}
