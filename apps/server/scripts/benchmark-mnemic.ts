import { FeatureFlagsSchema } from "@mnemic/shared/flags";
import type { z } from "zod";
import { parseUsagePricing } from "../src/usage/pricing.js";
import {
  createModelCallBudget,
  guardBenchmarkAnswers,
  type ModelCallBudget,
} from "./benchmark-call-budget.js";
import { createBenchmarkMeter, type MeasuredModel } from "./benchmark-usage.js";
import {
  memoryBaselineSuiteOptions,
  runMemoryBaselineSuiteByMethod,
  type BaselineMethod,
  type BaselineModel,
} from "./context-baselines.js";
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
type SuiteDependencies = Omit<ReplayDependencies, "answerModel" | "callBudget">;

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

function guardBaselines(model: BaselineModel, budget: ModelCallBudget): BaselineModel {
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
  dependencies: SuiteDependencies & { model: BaselineModel },
) {
  const options = suiteOptions.parse(input);
  const { model, ...replay } = dependencies;
  return executeSuite(options, replay, () => model, benchmarkBudget(options.maxModelCalls));
}

export async function runMeasuredMemoryBenchmarkSuite(
  input: unknown,
  dependencies: SuiteDependencies & { model: MeasuredModel; pricingJson?: string },
) {
  const options = suiteOptions.required({ maxModelCalls: true }).parse(input);
  const { model, pricingJson, ...replay } = dependencies;
  const prices = parseUsagePricing(pricingJson);
  const budget = createModelCallBudget(options.maxModelCalls, "BENCHMARK");
  const meter = createBenchmarkMeter(model);
  const run = await executeSuite(options, replay, meter.modelFor, budget);
  return { run, ...(await meter.finish(replay, run.mnemic, budget.summary().used, prices)) };
}

async function executeSuite(
  options: z.infer<typeof suiteOptions>,
  replay: SuiteDependencies,
  modelFor: (method: "mnemic" | BaselineMethod) => BaselineModel,
  budget?: ModelCallBudget,
) {
  const { extractionModel, mnemicFlagOverrides, maxModelCalls: _limit, ...baseline } = options;
  const mnemic = await replayBenchmark(
    { ...baseline, extractionModel, mnemicFlagOverrides },
    { ...replay, answerModel: modelFor("mnemic") },
    budget,
  );
  const suite = await runMemoryBaselineSuiteByMethod(baseline, (method) => {
    const model = modelFor(method);
    return budget ? guardBaselines(model, budget) : model;
  });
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
