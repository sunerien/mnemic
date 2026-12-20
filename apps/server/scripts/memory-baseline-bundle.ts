import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { prepareMemoryBaselineReview } from "./memory-baseline-review.js";
import { memoryMetricAnnotationSchema } from "./memory-metrics.js";
import {
  comparisonMethods,
  runUsageSchema,
  validateMemoryComparison,
} from "./memory-run-comparison.js";

const inputSchema = z
  .object({
    suite: z.unknown(),
    review: z.unknown(),
    mnemic: z
      .object({
        datasetId: z.string(),
        generationModel: z.string(),
        seed: z.number().int().safe(),
        annotations: memoryMetricAnnotationSchema,
      })
      .strict(),
    usage: z.record(z.enum(comparisonMethods), runUsageSchema).default({}),
  })
  .strict();

// Pick only the editable fields. The comparison contract validates the final
// grades and fact IDs, including consistency with the frozen answerability.
const editsSchema = z.object({
  rows: z.array(
    z.object({
      annotation: z
        .object({ observed: z.string(), recalledFactIds: z.array(z.string()) })
        .nullable(),
    }),
  ),
  mem0Writes: z.array(z.object({ label: z.string() })),
});

export function buildMemoryBaselineBundle(input: unknown) {
  return prepareMemoryBaselineBundle(input).bundle;
}

// Keep the validated question pairs available to diagnostics without changing the export.
export function prepareMemoryBaselineBundle(input: unknown) {
  const { suite, review, mnemic, usage } = inputSchema.parse(input);
  const draft = prepareMemoryBaselineReview(suite);
  const { schemaVersion, datasetId, generationModel, seed, fullContextOverflowQuestionIds } = draft;
  if (
    mnemic.datasetId !== datasetId ||
    mnemic.generationModel !== generationModel ||
    mnemic.seed !== seed
  ) {
    throw Error("INCOMPATIBLE_MNEMIC_RUN");
  }

  const edits = editsSchema.parse(review);
  const rows = draft.rows.map((row, index) => {
    const grade = edits.rows[index]?.annotation;
    if (row.status === "context-overflow") {
      if (row.baseline !== "full-context" || grade !== null)
        throw Error("INVALID_COMPARISON_OVERFLOW");
      return { ...row, annotation: null };
    }
    if (!grade || !row.annotation || (!row.sessionIds.length && grade.recalledFactIds.length)) {
      throw Error("INVALID_BASELINE_GRADE");
    }
    return { ...row, annotation: { ...row.annotation, ...grade } };
  });
  const mem0Writes = draft.mem0Writes.map((write, index) => ({
    ...write,
    label: edits.mem0Writes[index]?.label,
  }));
  // Compare the entire reconstructed document, including source text and row
  // identity, before discarding the non-scoring fields.
  if (!isDeepStrictEqual(review, { ...draft, rows, mem0Writes })) {
    throw Error("BASELINE_REVIEW_MISMATCH");
  }

  const runs = comparisonMethods.map((method) => ({
    method,
    ...(usage[method] ?? { totalTokens: null, estimatedCost: null }),
    annotations:
      method === "mnemic"
        ? mnemic.annotations
        : {
            schemaVersion,
            writes:
              method === "mem0-style" ? mem0Writes.map(({ id, label }) => ({ id, label })) : [],
            questions: rows.flatMap((row) =>
              row.baseline === method && row.annotation ? [row.annotation] : [],
            ),
          },
  }));
  return validateMemoryComparison({
    schemaVersion,
    datasetId,
    generationModel,
    seed,
    fullContextOverflowQuestionIds,
    runs,
  });
}
