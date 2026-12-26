import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { buildMemoryBenchmark } from "./memory-benchmark.js";
import {
  analyzeCorrectionPairs,
  analyzePostDeletion,
  analyzeTemporalPairs,
  memoryMetricAnnotationSchema,
  scoreMemoryMetricRun,
  scoreMemoryQuestionMetrics,
} from "./memory-metrics.js";

export const comparisonMethods = [
  "mnemic",
  "no-memory",
  "sliding-window",
  "vector-memory",
  "full-context",
  "mem0-style",
] as const;
export const runUsageSchema = z
  .object({
    totalTokens: z.string().regex(/^\d+$/).nullable(),
    estimatedCost: z
      .object({
        currency: z.string().regex(/^[A-Z]{3}$/),
        amount: z.string().regex(/^\d+\.\d{12}$/),
      })
      .strict()
      .nullable(),
  })
  .strict();

type Usage = z.infer<typeof runUsageSchema>;

const stageUsage = runUsageSchema
  .extend({ calls: z.number().int().nonnegative().safe() })
  .refine(canSumUsage)
  .refine((row) => row.calls > 0 || (row.totalTokens === null && row.estimatedCost === null));

export const usageBreakdownSchema = z
  .object({ answers: stageUsage, memory: stageUsage.nullable() })
  .strict();

export function matchesUsageBreakdown(
  { answers, memory }: z.infer<typeof usageBreakdownSchema>,
  total: Usage,
  coverage: "complete" | "incomplete",
  pricingRevision: string | null,
) {
  if (!memory)
    return coverage === "incomplete" && total.totalTokens === null && total.estimatedCost === null;
  if (coverage !== "complete" || (memory.estimatedCost && !pricingRevision)) return false;
  const combined = createUsageAccumulator();
  if (answers.calls) combined.add(answers);
  if (memory.calls) combined.add(memory);
  return isDeepStrictEqual(combined.summary(), total);
}

// A correction can replace the version of the same belief. Count repeats by version.
export function selectionExposure(rows: { beliefVersionIds: string[] }[]) {
  const versions = rows.flatMap((row) => row.beliefVersionIds.map((id) => id.toLowerCase()));
  return {
    questionsWithSelections: rows.filter((row) => row.beliefVersionIds.length > 0).length,
    versionSelections: versions.length,
    repeatVersionSelections: versions.length - new Set(versions).size,
  };
}

// Bound BigInt conversions on offline inputs without modifying the source receipts.
const maxIntegerDigits = 128;
export function boundedUsage({ totalTokens, estimatedCost }: Usage, priced: boolean): Usage {
  return {
    totalTokens: totalTokens && totalTokens.length <= maxIntegerDigits ? totalTokens : null,
    estimatedCost:
      priced && estimatedCost && estimatedCost.amount.indexOf(".") <= maxIntegerDigits
        ? estimatedCost
        : null,
  };
}

// Stage totals are operands when the offline report checks the combined receipt.
export function canSumUsage(row: Usage) {
  const bounded = boundedUsage(row, true);
  return (
    bounded.totalTokens === row.totalTokens &&
    bounded.estimatedCost?.amount === row.estimatedCost?.amount
  );
}

function costUnits(amount: string) {
  return BigInt(amount.replace(".", ""));
}

export function formatCost(units: bigint) {
  const digits = (units < 0n ? -units : units).toString().padStart(13, "0");
  return (units < 0n ? "-" : "") + digits.slice(0, -12) + "." + digits.slice(-12);
}

export function usageDifference(control: Usage, variant: Usage, samePrices: boolean) {
  return usageTotalsDifference(
    boundedUsage(control, true),
    boundedUsage(variant, true),
    samePrices,
  );
}

// Batch totals can carry into extra digits. Bound each input receipt before summing.
export function usageTotalsDifference(before: Usage, after: Usage, samePrices: boolean) {
  const a = before.estimatedCost;
  const b = after.estimatedCost;
  return {
    totalTokens:
      before.totalTokens !== null && after.totalTokens !== null
        ? (BigInt(after.totalTokens) - BigInt(before.totalTokens)).toString()
        : null,
    estimatedCost:
      samePrices && a && b && a.currency === b.currency
        ? { currency: a.currency, amount: formatCost(costUnits(b.amount) - costUnits(a.amount)) }
        : null,
  };
}

export function createUsageAccumulator() {
  let observed = false;
  let tokens: bigint | null = 0n;
  let cost: bigint | null = 0n;
  let currency: string | undefined;

  function add(row: Usage | null) {
    observed = true;
    const price = row?.estimatedCost;
    if (tokens === null || row?.totalTokens == null) tokens = null;
    else tokens += BigInt(row.totalTokens);
    if (cost === null || !price || (currency && currency !== price.currency)) cost = null;
    else {
      currency = price.currency;
      // All receipts use exactly twelve fractional places.
      cost += costUnits(price.amount);
    }
  }
  function summary(): Usage {
    if (!observed) return { totalTokens: null, estimatedCost: null };
    return {
      totalTokens: tokens?.toString() ?? null,
      estimatedCost: cost !== null && currency ? { currency, amount: formatCost(cost) } : null,
    };
  }
  return { add, summary };
}

const comparisonSchema = z
  .object({
    schemaVersion: z.literal(1),
    datasetId: z.string().min(1),
    generationModel: z.string().trim().min(1),
    seed: z.number().int().safe(),
    fullContextOverflowQuestionIds: z
      .array(z.string())
      .max(1000)
      .refine((ids) => new Set(ids).size === ids.length)
      .default([]),
    runs: z
      .array(
        runUsageSchema.extend({
          method: z.enum(comparisonMethods),
          annotations: memoryMetricAnnotationSchema,
        }),
      )
      .length(comparisonMethods.length)
      .refine(
        (runs) => new Set(runs.map(({ method }) => method)).size === comparisonMethods.length,
      ),
  })
  .strict();

export function validateMemoryComparison(input: unknown) {
  const bundle = comparisonSchema.parse(input);
  const { runs, fullContextOverflowQuestionIds, datasetId } = bundle;
  const benchmark = buildMemoryBenchmark();
  if (datasetId !== benchmark.datasetId) throw Error("UNKNOWN_MEMORY_BENCHMARK");

  const byMethod = new Map(runs.map((run) => [run.method, run]));
  const reference = new Set(byMethod.get("mnemic")!.annotations.questions.map(({ id }) => id));
  if (reference.size === 0) throw Error("EMPTY_COMPARISON_QUESTION_SET");

  const questions = benchmark.projects
    .flatMap((project) => project.questions)
    .filter(({ id }) => reference.has(id));
  if (questions.length !== reference.size) throw Error("UNKNOWN_COMPARISON_QUESTION");
  const benchmarkQuestions = new Map(questions.map((question) => [question.id, question]));

  const overflowIds = new Set(fullContextOverflowQuestionIds);
  if (fullContextOverflowQuestionIds.some((id) => !benchmarkQuestions.has(id))) {
    throw Error("UNKNOWN_COMPARISON_OVERFLOW_QUESTION");
  }
  const fittingCount = questions.length - overflowIds.size;

  for (const { method, annotations } of runs) {
    const expectedCount = method === "full-context" ? fittingCount : questions.length;
    if (annotations.questions.length !== expectedCount) {
      throw Error("INCOMPATIBLE_COMPARISON_QUESTIONS");
    }
    for (const question of annotations.questions) {
      const frozen = benchmarkQuestions.get(question.id);
      if (!frozen || (method === "full-context" && overflowIds.has(question.id))) {
        throw Error("INCOMPATIBLE_COMPARISON_QUESTIONS");
      }
      if (
        question.kind !== frozen.kind ||
        question.expected !== frozen.gold.expected ||
        question.staleFactIds.length !== frozen.gold.staleFactIds.length ||
        !frozen.gold.staleFactIds.every((id) => question.staleFactIds.includes(id))
      ) {
        throw Error("INCOMPATIBLE_COMPARISON_GOLD");
      }
    }
  }

  // Synthetic v1 has two conflict probes per project in recorded-time order.
  const pairs = benchmark.projects.flatMap((project) => {
    const [before, after] = project.questions.filter((q) => q.kind === "conflict");
    if (!before || !after || !reference.has(before.id) || !reference.has(after.id)) return [];
    return [
      {
        before: before.id,
        after: after.id,
        overflow: overflowIds.has(before.id) || overflowIds.has(after.id),
      },
    ];
  });
  // Match by evidence cutoff. Both conflict questions ask about the same date.
  const temporalPairs = benchmark.projects.flatMap((project) => {
    const historical = project.questions.find((q) => q.kind === "temporal");
    if (!historical || !reference.has(historical.id)) return [];
    const recent = project.questions
      .filter((q) => q.kind === "conflict")
      .find((q) => q.untilSessionId === historical.untilSessionId);
    if (!recent || !reference.has(recent.id)) return [];
    return [
      {
        historical: historical.id,
        recent: recent.id,
        historicalFactId: historical.gold.factId,
        recentFactId: recent.gold.factId,
        overflow: overflowIds.has(historical.id) || overflowIds.has(recent.id),
      },
    ];
  });
  return { bundle, byMethod, overflowIds, questions, pairs, temporalPairs };
}

export function compareMemoryRuns(input: unknown) {
  return prepareMemoryComparison(input).comparison;
}

// Keep the validated annotations available for scale diagnostics without serializing them.
export function prepareMemoryComparison(input: unknown) {
  const { bundle, byMethod, overflowIds, questions, pairs, temporalPairs } =
    validateMemoryComparison(input);
  const { runs: _runs, fullContextOverflowQuestionIds: _overflow, ...metadata } = bundle;
  const fitting = questions.filter(({ id }) => !overflowIds.has(id));
  const overflowing = questions.filter(({ id }) => overflowIds.has(id));
  const overflowMethods = comparisonMethods.filter((method) => method !== "full-context");

  function diagnostics(
    cohort: typeof questions,
    methods: readonly (typeof comparisonMethods)[number][],
    overflow: boolean,
  ) {
    const selected = pairs.filter((pair) => pair.overflow === overflow);
    const dates = temporalPairs.filter((pair) => pair.overflow === overflow);
    const postDeletion = [];
    const correctionPairs = [];
    const temporal = [];
    for (const method of methods) {
      const { annotations } = byMethod.get(method)!;
      const grades = new Map(annotations.questions.map((q) => [q.id, q]));
      const { summary } = analyzePostDeletion(cohort.map(({ id }) => grades.get(id)!));
      postDeletion.push({ method, ...summary });
      correctionPairs.push({ method, ...analyzeCorrectionPairs(selected, grades).summary });
      temporal.push({ method, ...analyzeTemporalPairs(dates, grades).summary });
    }
    return { postDeletion, correctionPairs, temporalPairs: temporal };
  }

  const rows = comparisonMethods.map((method) => {
    const { annotations, totalTokens, estimatedCost } = byMethod.get(method)!;
    const { schemaVersion: _schemaVersion, ...metrics } = scoreMemoryMetricRun({
      ...annotations,
      questions: annotations.questions.filter(({ id }) => !overflowIds.has(id)),
    });
    return { method, totalTokens, estimatedCost, metrics };
  });

  const report = {
    ...metadata,
    questionIds: fitting.map(({ id }) => id),
    rows,
    ...diagnostics(fitting, comparisonMethods, false),
  };
  const comparison = {
    ...report,
    ...(overflowIds.size
      ? {
          fullContextOverflow: {
            questionIds: overflowing.map(({ id }) => id),
            ...diagnostics(overflowing, overflowMethods, true),
            rows: overflowMethods.map((method) => ({
              method,
              metrics: scoreMemoryQuestionMetrics(
                byMethod.get(method)!.annotations.questions.filter(({ id }) => overflowIds.has(id)),
              ),
            })),
          },
        }
      : {}),
  };
  return { comparison, byMethod };
}
