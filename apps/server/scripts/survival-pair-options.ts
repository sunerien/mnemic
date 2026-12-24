import { z } from "zod";
import { FeatureFlagsSchema } from "@mnemic/shared/flags";
import { baselineOptions } from "./benchmark-answer.js";

const callLimit = z.number().int().positive().safe();
const modelLabel = z.string().trim().min(1);
export const benchmarkFlagOverridesSchema = FeatureFlagsSchema.pick({
  retrieval_vector: true,
  retrieval_keyword: true,
  retrieval_entity: true,
  retrieval_time: true,
  memory_gate: true,
  authority_resolution: true,
  read_time_reinforcement: true,
}).partial();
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
// Version the entire projection policy so a saved comparison has one interpretation.
export const survivalDecayProfile = Object.freeze({
  id: "idle-30d-v1",
  idleDays: 30,
  halfLifeDays: Object.freeze({ decision: 28, preference: 14, progress: 7 }),
  weight: 0.5,
} as const);

export function survivalDecayExperiment(
  experiment: "read" | "write" | undefined,
  enabled: boolean | undefined,
) {
  if (!enabled) return undefined;
  if (!experiment) throw Error("INVALID_SURVIVAL_DECAY_PROFILE");
  return survivalDecayProfile;
}

export const survivalMnemicOptions = baselineOptions.extend({
  resolutionExperiment: z.enum(["write", "read"]).optional(),
  mnemicFlagOverrides: benchmarkFlagOverridesSchema
    .extend({
      decay: FeatureFlagsSchema.shape.decay.optional(),
    })
    .optional(),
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
