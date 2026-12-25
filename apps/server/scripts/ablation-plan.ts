import { z } from "zod";
import { DEFAULT_FEATURE_FLAGS, FeatureFlagsSchema, type FeatureFlags } from "@mnemic/shared/flags";
import { suiteOptions } from "./benchmark-options.js";
import { planMemoryBenchmark } from "./benchmark-preflight.js";
import { benchmarkResolutionProfile, survivalPairOptions } from "./survival-pair-options.js";
import { planSurvivalRun } from "./survival-preflight.js";

const control = FeatureFlagsSchema.omit({
  decay: true,
  reranker: true,
  read_time_resolution: true,
  read_time_reinforcement: true,
})
  .partial()
  .optional();
const managed = { resolutionExperiment: true, mnemicFlagOverrides: true } as const;
const inputSchema = z.discriminatedUnion("suite", [
  z
    .object({
      suite: z.literal("benchmark"),
      options: suiteOptions.omit(managed).required({ maxModelCalls: true }),
      control,
    })
    .strict(),
  z
    .object({
      suite: z.literal("survival"),
      options: survivalPairOptions.omit(managed).required({ maxModelCalls: true }),
      control,
    })
    .strict(),
]);

// Use one shared control per ranking algorithm. Replay, decay and Score require RRF.
const rrf = benchmarkResolutionProfile.id;
const profiles = {
  retrieval_vector: "default",
  retrieval_keyword: "default",
  retrieval_entity: "default",
  retrieval_time: "default",
  memory_gate: "default",
  authority_resolution: "default",
  read_time_reinforcement: "default",
  decay: rrf,
  reranker: rrf,
  read_time_resolution: rrf,
} as const satisfies Record<keyof FeatureFlags, "default" | typeof rrf>;

export function planMemoryAblation(input: unknown) {
  const { suite, options, control } = inputSchema.parse(input);
  // Resolve the selection once. Every arm replays exactly the same questions.
  const preflight = suite === "benchmark" ? planMemoryBenchmark : planSurvivalRun;
  const { datasetId, projectCount, questionCount } = preflight({ options });
  const baseline = FeatureFlagsSchema.parse({
    ...DEFAULT_FEATURE_FLAGS,
    ...control,
    decay: false,
    reranker: false,
    read_time_reinforcement: false,
    read_time_resolution: false,
  });
  const runs = (["default", rrf] as const).flatMap((profile) => {
    const variants = FeatureFlagsSchema.keyof().options.filter(
      (flag) => profiles[flag] === profile,
    );
    return [null, ...variants].map((flag) => {
      const flags = { ...baseline };
      if (flag) flags[flag] = !flags[flag];
      const { read_time_resolution, ...mnemicFlagOverrides } = flags;
      const mode: "read" | "write" = read_time_resolution ? "read" : "write";
      const settings = {
        mnemicFlagOverrides,
        ...(profile === rrf ? { resolutionExperiment: mode } : {}),
      };
      return { profile, flag, settings };
    });
  });
  return {
    schemaVersion: 1,
    suite,
    datasetId,
    projectCount,
    questionCount,
    options,
    maxModelCallsTotal: String(BigInt(options.maxModelCalls) * BigInt(runs.length)),
    runs,
  };
}
