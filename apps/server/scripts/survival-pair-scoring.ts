import { z } from "zod";
import { buildMemorySurvivalDataset } from "./memory-survival-dataset.js";
import { scoreMemorySurvival } from "./memory-survival-scoring.js";

const methods = ["mnemic", "vector-memory"] as const;
const grade = z.enum(["correct", "incorrect", "abstain"]);
const positiveInteger = z.number().int().positive().safe();
const label = z.string().trim().min(1);

// Project only the artifact fields needed to match and score outcomes.
const result = z.object({
  questionId: z.string(),
  status: z.enum(["answered", "context-overflow"]),
  inputTokens: positiveInteger,
  answer: z.string().optional(),
});

const inputSchema = z
  .object({
    pair: z
      .object({
        schemaVersion: z.literal(1),
        datasetId: label,
        generationModel: label,
        embeddingModel: label,
        extractionModel: label,
        seed: z.number().int().safe(),
        topK: positiveInteger,
        inputTokenBudget: positiveInteger,
        rows: z
          .array(
            z.object({
              questionId: z.string(),
              mnemic: result.extend({ untilSessionId: z.string() }),
              vectorMemory: result.extend({ baseline: z.literal("vector-memory") }),
            }),
          )
          .max(180),
      })
      .strict(),
    grades: z
      .array(
        z
          .object({
            questionId: z.string(),
            method: z.enum(methods),
            outcome: grade,
          })
          .strict(),
      )
      .max(360),
  })
  .strict();

const resultKey = { mnemic: "mnemic", "vector-memory": "vectorMemory" } as const;
type Outcome = z.infer<typeof grade> | "context-overflow";

export function scoreSurvivalPair(input: unknown) {
  const { pair, grades } = inputSchema.parse(input);
  const dataset = buildMemorySurvivalDataset();
  if (pair.datasetId !== dataset.datasetId) throw Error("UNKNOWN_SURVIVAL_DATASET");

  const cutoffs = new Map(
    dataset.projects.flatMap(({ questions }) =>
      questions.map(({ id, untilSessionId }) => [id, untilSessionId] as const),
    ),
  );
  const rows = new Map<string, (typeof pair.rows)[number]>();
  for (const row of pair.rows) {
    const cutoff = cutoffs.get(row.questionId);
    if (!cutoff || cutoff !== row.mnemic.untilSessionId || rows.has(row.questionId)) {
      throw Error("INVALID_SURVIVAL_PAIR_QUESTION");
    }
    for (const { questionId, status, inputTokens, answer } of [row.mnemic, row.vectorMemory]) {
      const answered = status === "answered";
      if (
        row.questionId !== questionId ||
        answered !== inputTokens <= pair.inputTokenBudget ||
        answered !== (answer !== undefined)
      ) {
        throw Error("INVALID_SURVIVAL_PAIR_RESULT");
      }
    }
    rows.set(row.questionId, row);
  }

  const runs = methods.map((method) => {
    const outcomes = new Map<string, Outcome>();
    const key = resultKey[method];
    for (const row of rows.values()) {
      if (row[key].status === "context-overflow") outcomes.set(row.questionId, "context-overflow");
    }
    for (const entry of grades) {
      if (entry.method !== method) continue;
      const row = rows.get(entry.questionId);
      if (!row || outcomes.has(entry.questionId)) throw Error("INVALID_SURVIVAL_GRADE");
      outcomes.set(entry.questionId, entry.outcome);
    }
    return {
      method,
      outcomes: Array.from(outcomes, ([questionId, outcome]) => ({ questionId, outcome })),
    };
  });

  return {
    ...scoreMemorySurvival({
      schemaVersion: pair.schemaVersion,
      datasetId: pair.datasetId,
      generationModel: pair.generationModel,
      seed: pair.seed,
      runs,
    }),
    embeddingModel: pair.embeddingModel,
    extractionModel: pair.extractionModel,
    inputTokenBudget: pair.inputTokenBudget,
    topK: pair.topK,
  };
}
