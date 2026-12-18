import { z } from "zod";
import { memoryBaselineSuiteOptions } from "./context-baselines.js";
import { benchmarkFlagOverridesSchema, survivalPairOptions } from "./survival-pair-options.js";

export const benchmarkOptions = survivalPairOptions.omit({ topK: true }).extend({
  mnemicFlagOverrides: benchmarkFlagOverridesSchema.optional(),
  resolutionExperiment: z.enum(["write", "read"]).optional(),
});

export const suiteOptions = memoryBaselineSuiteOptions.merge(benchmarkOptions);

export function checkResolutionFlags(experiment: "write" | "read" | undefined, reinforce: boolean) {
  if (experiment && reinforce) throw Error("INVALID_BENCHMARK_RESOLUTION_FLAGS");
}
