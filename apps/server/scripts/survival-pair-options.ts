import { z } from "zod";
import { FeatureFlagsSchema } from "@mnemic/shared/flags";
import { QWEN_RERANKER_MODEL } from "@mnemic/shared/management";
import { baselineOptions } from "./benchmark-answer.js";

const callLimit = z.number().int().positive().safe();
const modelLabel = z.string().trim().min(1);
export const benchmarkFlagOverridesSchema = FeatureFlagsSchema.pick({
  retrieval_vector: true,
  retrieval_keyword: true,
  retrieval_entity: true,
  retrieval_time: true,
  memory_gate: true,
  decay: true,
  reranker: true,
  authority_resolution: true,
  read_time_reinforcement: true,
}).partial();

export const benchmarkRerankerProfileSchema = z
  .object({
    providerId: z.string().uuid().toLowerCase(),
    revision: z.number().int().nonnegative().safe(),
    model: z.literal(QWEN_RERANKER_MODEL),
  })
  .strict();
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
export const benchmarkDecayProfile = Object.freeze({
  id: "idle-30d-v1",
  idleDays: 30,
  halfLifeDays: Object.freeze({ decision: 28, preference: 14, progress: 7 }),
  weight: 0.5,
} as const);

export function benchmarkDecayExperiment(
  scope: "SURVIVAL" | "BENCHMARK",
  experiment: "read" | "write" | undefined,
  enabled: boolean | undefined,
) {
  if (!enabled) return undefined;
  if (!experiment) throw Error("INVALID_" + scope + "_DECAY_PROFILE");
  return benchmarkDecayProfile;
}

export const survivalMnemicOptions = baselineOptions.extend({
  resolutionExperiment: z.enum(["write", "read"]).optional(),
  mnemicFlagOverrides: benchmarkFlagOverridesSchema.optional(),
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
