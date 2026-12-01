import { compareMemoryRuns } from "./memory-run-comparison.js";

type Comparison = ReturnType<typeof compareMemoryRuns>;
type Row = Comparison["rows"][number];
type Status = "pass" | "fail" | "insufficient-data";
type Fraction = { numerator: bigint; denominator: bigint };

function score(method: Row["method"], metrics: Row["metrics"]) {
  let numerator = 0n;
  let denominator = 1n;
  const names = [
    "writePrecision",
    "noiseRate",
    "conflictResolutionAccuracy",
    "temporalAccuracy",
    "staleRecallRate",
    "abstentionAccuracy",
  ] as const;
  const missingMetrics: (typeof names)[number][] = [];
  for (const name of names) {
    const rate = metrics[name];
    if (rate.denominator === 0) {
      missingMetrics.push(name);
      continue;
    }
    const size = BigInt(rate.denominator);
    const successes = BigInt(rate.numerator);
    const favorable =
      name === "noiseRate" || name === "staleRecallRate" ? size - successes : successes;
    numerator = numerator * size + favorable * denominator;
    denominator *= size;
  }

  const mean = missingMetrics.length
    ? null
    : { numerator, denominator: denominator * BigInt(names.length) };
  return { method, mean, missingMetrics };
}

function percentage(numerator: bigint, denominator: bigint) {
  return Number(numerator * 100n) / Number(denominator);
}

function difference(a: Fraction, b: Fraction) {
  return a.numerator * b.denominator - b.numerator * a.denominator;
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
