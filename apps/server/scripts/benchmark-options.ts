import { FeatureFlagsSchema } from "@mnemic/shared/flags";
import { memoryBaselineSuiteOptions } from "./context-baselines.js";
import { benchmarkFlagOverridesSchema, survivalPairOptions } from "./survival-pair-options.js";

export const suiteFlagOverrides = benchmarkFlagOverridesSchema.extend({
  reranker: FeatureFlagsSchema.shape.reranker.optional(),
});
export const benchmarkOptions = survivalPairOptions.omit({ topK: true }).extend({
  mnemicFlagOverrides: suiteFlagOverrides.optional(),
});

export function checkBenchmarkReranker(
  enabled: boolean | undefined,
  experiment: "read" | "write" | undefined,
  capped: boolean,
) {
  if (enabled && (!experiment || !capped)) throw Error("INVALID_BENCHMARK_RERANKER");
}

export const suiteOptions = memoryBaselineSuiteOptions.merge(benchmarkOptions);

export function checkResolutionFlags(experiment: "write" | "read" | undefined, reinforce: boolean) {
  if (experiment && reinforce) throw Error("INVALID_BENCHMARK_RESOLUTION_FLAGS");
}
