import { runSurvivalVectorBaseline } from "./context-baselines.js";
import { createSurvivalCallBudget } from "./survival-call-budget.js";
import { runSurvivalMnemic } from "./survival-mnemic.js";
import { survivalPairOptions } from "./survival-pair-options.js";

type Dependencies = Omit<Parameters<typeof runSurvivalMnemic>[1], "answerModel" | "callBudget"> & {
  model: Parameters<typeof runSurvivalVectorBaseline>[1];
};

export async function runSurvivalPair(input: unknown, dependencies: Dependencies) {
  const {
    generationModel,
    embeddingModel,
    extractionModel,
    seed,
    topK,
    maxModelCalls,
    mnemicFlagOverrides,
    ...options
  } = survivalPairOptions.parse(input);
  const { model, ...mnemicDependencies } = dependencies;
  const callBudget =
    maxModelCalls === undefined ? undefined : createSurvivalCallBudget(maxModelCalls);
  const guardedModel: typeof model = callBudget
    ? {
        countInputTokens: (messages) => model.countInputTokens(messages),
        answer: async (messages) => {
          await callBudget.admit();
          return model.answer(messages);
        },
        embed: async (text) => {
          await callBudget.admit();
          return model.embed(text);
        },
      }
    : model;
  const mnemic = await runSurvivalMnemic(
    { ...options, mnemicFlagOverrides },
    {
      ...mnemicDependencies,
      answerModel: guardedModel,
      ...(callBudget ? { callBudget } : {}),
    },
  );
  const vector = await runSurvivalVectorBaseline({ ...options, topK }, guardedModel);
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
    mnemicFlagsSnapshot: mnemic.mnemicFlagsSnapshot,
    ...(callBudget ? { modelCallBudget: callBudget.summary() } : {}),
    rows,
  };
}
