import { z } from "zod";
import { baselineOptions } from "./benchmark-answer.js";
import { runSurvivalVectorBaseline } from "./context-baselines.js";
import { runSurvivalMnemic } from "./survival-mnemic.js";

const modelLabel = z.string().trim().min(1);
const pairOptions = baselineOptions.extend({
  topK: z.number().int().positive().safe(),
  generationModel: modelLabel,
  embeddingModel: modelLabel,
  extractionModel: modelLabel,
  seed: z.number().int().safe(),
});

type Dependencies = Omit<Parameters<typeof runSurvivalMnemic>[1], "answerModel"> & {
  model: Parameters<typeof runSurvivalVectorBaseline>[1];
};

export async function runSurvivalPair(input: unknown, dependencies: Dependencies) {
  const { generationModel, embeddingModel, extractionModel, seed, topK, ...options } =
    pairOptions.parse(input);
  const { model, ...mnemicDependencies } = dependencies;
  const mnemic = await runSurvivalMnemic(options, { ...mnemicDependencies, answerModel: model });
  const vector = await runSurvivalVectorBaseline({ ...options, topK }, model);
  if (
    mnemic.datasetId !== vector.datasetId ||
    mnemic.schemaVersion !== vector.schemaVersion ||
    mnemic.rows.length !== vector.rows.length
  ) {
    throw Error("SURVIVAL_PAIR_MISMATCH");
  }

  const rows = mnemic.rows.map((result, index) => {
    const vectorMemory = vector.rows[index];
    if (!vectorMemory || vectorMemory.questionId !== result.questionId) {
      throw Error("SURVIVAL_PAIR_MISMATCH");
    }
    return { questionId: result.questionId, mnemic: result, vectorMemory };
  });

  return {
    schemaVersion: mnemic.schemaVersion,
    datasetId: mnemic.datasetId,
    generationModel,
    embeddingModel,
    extractionModel,
    seed,
    inputTokenBudget: options.inputTokenBudget,
    topK,
    rows,
  };
}
