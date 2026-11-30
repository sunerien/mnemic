import { z } from "zod";
import { buildMemoryBenchmark } from "./memory-benchmark.js";
import { memoryMetricRunSchema, scoreMemoryMetricRun } from "./memory-metrics.js";

const methods = [
  "mnemic",
  "no-memory",
  "sliding-window",
  "vector-memory",
  "full-context",
  "mem0-style",
] as const;
const comparisonSchema = z
  .object({
    schemaVersion: z.literal(1),
    datasetId: z.string().min(1),
    generationModel: z.string().trim().min(1),
    seed: z.number().int().safe(),
    runs: z
      .array(
        z
          .object({
            method: z.enum(methods),
            annotations: memoryMetricRunSchema,
            totalTokens: z.string().regex(/^\d+$/).nullable(),
            estimatedCost: z
              .object({
                currency: z.string().regex(/^[A-Z]{3}$/),
                amount: z.string().regex(/^\d+\.\d{12}$/),
              })
              .strict()
              .nullable(),
          })
          .strict(),
      )
      .length(methods.length)
      .refine((runs) => new Set(runs.map(({ method }) => method)).size === methods.length),
  })
  .strict();

export function compareMemoryRuns(input: unknown) {
  const { runs, ...metadata } = comparisonSchema.parse(input);
  const benchmark = buildMemoryBenchmark();
  if (metadata.datasetId !== benchmark.datasetId) throw Error("UNKNOWN_MEMORY_BENCHMARK");

  const byMethod = new Map(runs.map((run) => [run.method, run]));
  const reference = new Set(byMethod.get("mnemic")!.annotations.questions.map(({ id }) => id));
  if (reference.size === 0) throw Error("EMPTY_COMPARISON_QUESTION_SET");

  const questions = benchmark.projects
    .flatMap((project) => project.questions)
    .filter(({ id }) => reference.has(id));
  if (questions.length !== reference.size) throw Error("UNKNOWN_COMPARISON_QUESTION");
  const benchmarkQuestions = new Map(questions.map((question) => [question.id, question]));

  const rows = methods.map((method) => {
    const { annotations, totalTokens, estimatedCost } = byMethod.get(method)!;
    if (annotations.questions.length !== questions.length) {
      throw Error("INCOMPATIBLE_COMPARISON_QUESTIONS");
    }
    for (const question of annotations.questions) {
      const frozen = benchmarkQuestions.get(question.id);
      if (!frozen) throw Error("INCOMPATIBLE_COMPARISON_QUESTIONS");
      if (
        question.kind !== frozen.kind ||
        question.expected !== frozen.gold.expected ||
        question.staleFactIds.length !== frozen.gold.staleFactIds.length ||
        !frozen.gold.staleFactIds.every((id) => question.staleFactIds.includes(id))
      ) {
        throw Error("INCOMPATIBLE_COMPARISON_GOLD");
      }
    }

    const { schemaVersion: _schemaVersion, ...metrics } = scoreMemoryMetricRun(annotations);
    return { method, totalTokens, estimatedCost, metrics };
  });

  return { ...metadata, questionIds: questions.map(({ id }) => id), rows };
}
