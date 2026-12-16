import { FeatureFlagsSchema } from "@mnemic/shared/flags";
import { createModelCallBudget, guardBenchmarkAnswers } from "./benchmark-call-budget.js";
import { runMnemicReplay, type ReplayDependencies } from "./mnemic-replay.js";
import { survivalFlagOverridesSchema, survivalPairOptions } from "./survival-pair-options.js";

const benchmarkOptions = survivalPairOptions.omit({ topK: true }).extend({
  mnemicFlagOverrides: survivalFlagOverridesSchema
    .extend({
      retrieval_time: FeatureFlagsSchema.shape.retrieval_time.optional(),
    })
    .optional(),
});

export async function runBenchmarkMnemic(
  input: unknown,
  dependencies: Omit<ReplayDependencies, "callBudget">,
) {
  const { generationModel, embeddingModel, extractionModel, seed, maxModelCalls, ...options } =
    benchmarkOptions.parse(input);
  const { db, masterKey, providerName, factory, answerModel } = dependencies;
  const budget =
    maxModelCalls === undefined ? undefined : createModelCallBudget(maxModelCalls, "BENCHMARK");
  const replay = await runMnemicReplay("BENCHMARK", options, {
    db,
    masterKey,
    providerName,
    factory,
    ...(budget ? { callBudget: budget } : {}),
    answerModel: budget ? guardBenchmarkAnswers(answerModel, budget) : answerModel,
  });
  return {
    ...replay,
    generationModel,
    embeddingModel,
    extractionModel,
    seed,
    ...(budget ? { modelCallBudget: budget.summary() } : {}),
  };
}
