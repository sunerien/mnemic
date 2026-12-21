import type { compareMemoryRuns } from "./memory-run-comparison.js";

type Comparison = ReturnType<typeof compareMemoryRuns>;
type QuestionMetrics = NonNullable<Comparison["fullContextOverflow"]>["rows"][number]["metrics"];

function rate(name: string, metric?: QuestionMetrics["temporalAccuracy"]) {
  return {
    [name]: metric?.value,
    [name + "_numerator"]: metric?.numerator,
    [name + "_denominator"]: metric?.denominator,
  };
}

function questionRates(prefix: "fit" | "overflow", metrics?: QuestionMetrics) {
  return {
    ...rate(prefix + "_conflict_resolution_accuracy", metrics?.conflictResolutionAccuracy),
    ...rate(prefix + "_temporal_accuracy", metrics?.temporalAccuracy),
    ...rate(prefix + "_stale_recall_rate", metrics?.staleRecallRate),
    ...rate(prefix + "_abstention_accuracy", metrics?.abstentionAccuracy),
  };
}

// Only fixed identifiers, currency codes and non-negative numbers belong in these cells.
function cell(value: string | number | null | undefined) {
  const text = String(value ?? "");
  if (text && !/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(text))
    throw new Error("Invalid comparison cell");
  return '"' + text + '"';
}

export function memoryComparisonCsv({ rows, questionIds, fullContextOverflow }: Comparison) {
  // Usage and writes cover the entire run. Only question scores split by cohort.
  const records = rows.map(({ method, metrics, totalTokens, estimatedCost }) => {
    const overflow = fullContextOverflow?.rows.find((row) => row.method === method);
    return {
      method,
      fit_questions: questionIds.length,
      overflow_questions:
        overflow && fullContextOverflow ? fullContextOverflow.questionIds.length : 0,
      ...rate("write_precision", metrics.writePrecision),
      ...rate("noise_rate", metrics.noiseRate),
      ...questionRates("fit", metrics),
      ...questionRates("overflow", overflow?.metrics),
      total_tokens: totalTokens,
      estimated_cost: estimatedCost?.amount,
      currency: estimatedCost?.currency,
    };
  });
  return [Object.keys(records[0]!), ...records.map((record) => Object.values(record))]
    .map((row) => row.map(cell).join(",") + "\r\n")
    .join("");
}
