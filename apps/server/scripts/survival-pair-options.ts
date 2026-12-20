import { z } from "zod";
import { FeatureFlagsSchema } from "@mnemic/shared/flags";
import { baselineOptions } from "./benchmark-answer.js";

const callLimit = z.number().int().positive().safe();
const modelLabel = z.string().trim().min(1);
export const survivalFlagOverridesSchema = FeatureFlagsSchema.pick({
  retrieval_vector: true,
  retrieval_keyword: true,
  retrieval_entity: true,
  memory_gate: true,
  authority_resolution: true,
  read_time_reinforcement: true,
}).partial();
export const benchmarkFlagOverridesSchema = survivalFlagOverridesSchema.extend({
  retrieval_time: FeatureFlagsSchema.shape.retrieval_time.optional(),
});
// Both resolution arms use exactly the same anchor scoring path, including the control.
export const benchmarkResolutionProfile = Object.freeze({
  id: "rrf-v1",
  topK: 5,
  fusion: Object.freeze({
    mode: "rrf",
    k: 60,
    threshold: 0.001,
    perRouteLimit: 200,
    maxCandidates: 200,
  }),
} as const);
export const survivalMnemicOptions = baselineOptions.extend({
  resolutionExperiment: z.enum(["write", "read"]).optional(),
  mnemicFlagOverrides: survivalFlagOverridesSchema.optional(),
});
export const survivalPairOptions = survivalMnemicOptions.extend({
  maxModelCalls: callLimit.optional(),
  topK: z.number().int().positive().safe(),
  generationModel: modelLabel,
  embeddingModel: modelLabel,
  extractionModel: modelLabel,
  seed: z.number().int().safe(),
});

export const survivalCallBudgetSchema = z
  .object({ limit: callLimit, used: z.number().int().nonnegative().safe() })
  .strict()
  .refine(({ limit, used }) => used <= limit);
