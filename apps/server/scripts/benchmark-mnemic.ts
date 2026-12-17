import { FeatureFlagsSchema } from "@mnemic/shared/flags";
import type { z } from "zod";
import {
  createModelCallBudget,
  guardBenchmarkAnswers,
  type ModelCallBudget,
} from "./benchmark-call-budget.js";
import { memoryBaselineSuiteOptions, runMemoryBaselineSuite } from "./context-baselines.js";
import { runMnemicReplay, type ReplayDependencies } from "./mnemic-replay.js";
import { survivalFlagOverridesSchema, survivalPairOptions } from "./survival-pair-options.js";

const benchmarkOptions = survivalPairOptions.omit({ topK: true }).extend({
  mnemicFlagOverrides: survivalFlagOverridesSchema
    .extend({
      retrieval_time: FeatureFlagsSchema.shape.retrieval_time.optional(),
    })
    .optional(),
});

const suiteOptions = memoryBaselineSuiteOptions.merge(benchmarkOptions);
type SuiteModel = Parameters<typeof runMemoryBaselineSuite>[1];

async function replayBenchmark(
  options: z.infer<typeof benchmarkOptions>,
  dependencies: Omit<ReplayDependencies, "callBudget">,
  budget?: ModelCallBudget,
) {
  const { generationModel, embeddingModel, extractionModel, seed } = options;
  const { db, masterKey, providerName, factory, answerModel } = dependencies;
  const replay = await runMnemicReplay("BENCHMARK", options, {
    db,
    masterKey,
    providerName,
    factory,
    ...(budget ? { callBudget: budget } : {}),
    answerModel: budget ? guardBenchmarkAnswers(answerModel, budget) : answerModel,
  });
  return { ...replay, generationModel, embeddingModel, extractionModel, seed };
}

function benchmarkBudget(limit: number | undefined) {
  return limit === undefined ? undefined : createModelCallBudget(limit, "BENCHMARK");
}

export async function runBenchmarkMnemic(
  input: unknown,
  dependencies: Omit<ReplayDependencies, "callBudget">,
) {
  const options = benchmarkOptions.parse(input);
  const budget = benchmarkBudget(options.maxModelCalls);
  const report = await replayBenchmark(options, dependencies, budget);
  return { ...report, ...(budget ? { modelCallBudget: budget.summary() } : {}) };
}

function guardBaselines(model: SuiteModel, budget: ModelCallBudget): SuiteModel {
  return {
    ...guardBenchmarkAnswers(model, budget),
    async embed(text) {
      await budget.admit();
      return model.embed(text);
    },
    async extract(messages) {
      await budget.admit();
      return model.extract(messages);
    },
    async classify(fact, candidates) {
      await budget.admit();
      return model.classify(fact, candidates);
    },
  };
}

export async function runMemoryBenchmarkSuite(
  input: unknown,
  dependencies: Omit<ReplayDependencies, "answerModel" | "callBudget"> & { model: SuiteModel },
) {
  const { extractionModel, mnemicFlagOverrides, maxModelCalls, ...baseline } =
    suiteOptions.parse(input);
  const { model, ...replay } = dependencies;
  const budget = benchmarkBudget(maxModelCalls);
  const mnemic = await replayBenchmark(
    { ...baseline, extractionModel, mnemicFlagOverrides },
    { ...replay, answerModel: model },
    budget,
  );
  const suite = await runMemoryBaselineSuite(
    baseline,
    budget ? guardBaselines(model, budget) : model,
  );
  if (
    mnemic.datasetId !== suite.datasetId ||
    mnemic.schemaVersion !== suite.schemaVersion ||
    mnemic.rows.length !== suite.questionIds.length ||
    mnemic.rows.some((row, i) => row.questionId !== suite.questionIds[i])
  ) {
    throw Error("BENCHMARK_SUITE_MISMATCH");
  }
  return { mnemic, suite, ...(budget ? { modelCallBudget: budget.summary() } : {}) };
}
