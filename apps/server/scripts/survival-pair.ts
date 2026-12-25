import type { z } from "zod";
import { parseUsagePricing } from "../src/usage/pricing.js";
import type { ContextModel } from "./benchmark-answer.js";
import {
  createModelCallBudget,
  guardBenchmarkAnswers,
  type ModelCallBudget,
} from "./benchmark-call-budget.js";
import { createReplayMeter, type MeasuredVectorModel } from "./benchmark-usage.js";
import { runSurvivalVectorBaseline } from "./context-baselines.js";
import { runSurvivalMnemic } from "./survival-mnemic.js";
import { survivalPairOptions } from "./survival-pair-options.js";

type Replay = Omit<Parameters<typeof runSurvivalMnemic>[1], "answerModel" | "callBudget">;
type VectorModel = Parameters<typeof runSurvivalVectorBaseline>[1];

export async function runSurvivalPair(
  input: unknown,
  dependencies: Replay & { model: VectorModel },
) {
  const options = survivalPairOptions.parse(input);
  const { model, ...replay } = dependencies;
  const budget =
    options.maxModelCalls === undefined
      ? undefined
      : createModelCallBudget(options.maxModelCalls, "SURVIVAL");
  return executePair(options, replay, model, model, budget);
}

export async function runMeasuredSurvivalPair(
  input: unknown,
  dependencies: Replay & { model: MeasuredVectorModel; pricingJson?: string },
) {
  const options = survivalPairOptions.required({ maxModelCalls: true }).parse(input);
  const { model, pricingJson, ...replay } = dependencies;
  const prices = parseUsagePricing(pricingJson);
  const budget = createModelCallBudget(options.maxModelCalls, "SURVIVAL");
  const meter = createReplayMeter(model);
  const pair = await executePair(
    options,
    replay,
    meter.modelFor("mnemic"),
    meter.modelFor("vector-memory"),
    budget,
  );
  const { usage, pricingRevision, sdkCoverage, mnemicUsageBreakdown } = await meter.finish(
    replay,
    {
      rows: pair.rows.map((row) => row.mnemic),
      ...(pair.rerankerProfile ? { rerankerProfile: pair.rerankerProfile } : {}),
      extractionModel: pair.extractionModel,
      embeddingModel: pair.embeddingModel,
    },
    budget.summary().used,
    prices,
  );
  return {
    ...pair,
    metering: {
      pricingRevision,
      sdkCoverage,
      ...(mnemicUsageBreakdown && { mnemicUsageBreakdown }),
      usage: { mnemic: usage.mnemic!, "vector-memory": usage["vector-memory"]! },
    },
  };
}

async function executePair(
  input: z.infer<typeof survivalPairOptions>,
  mnemicDependencies: Replay,
  answerModel: ContextModel,
  vectorModel: VectorModel,
  callBudget?: ModelCallBudget,
) {
  const {
    generationModel,
    embeddingModel,
    extractionModel,
    seed,
    topK,
    maxModelCalls: _limit,
    mnemicFlagOverrides,
    resolutionExperiment,
    ...options
  } = input;
  const guardedVector: VectorModel = callBudget
    ? {
        ...guardBenchmarkAnswers(vectorModel, callBudget),
        embed: async (text) => {
          await callBudget.admit();
          return vectorModel.embed(text);
        },
      }
    : vectorModel;
  const mnemic = await runSurvivalMnemic(
    { ...options, mnemicFlagOverrides, resolutionExperiment },
    {
      ...mnemicDependencies,
      answerModel: callBudget ? guardBenchmarkAnswers(answerModel, callBudget) : answerModel,
      ...(callBudget ? { callBudget } : {}),
    },
  );
  const vector = await runSurvivalVectorBaseline({ ...options, topK }, guardedVector);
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
    ...(mnemic.resolutionProfile ? { resolutionProfile: mnemic.resolutionProfile } : {}),
    ...(mnemic.decayProfile ? { decayProfile: mnemic.decayProfile } : {}),
    ...(mnemic.rerankerProfile ? { rerankerProfile: mnemic.rerankerProfile } : {}),
    mnemicFlagsSnapshot: mnemic.mnemicFlagsSnapshot,
    ...(callBudget ? { modelCallBudget: callBudget.summary() } : {}),
    rows,
  };
}
