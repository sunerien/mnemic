import { z } from "zod";
import { baselineOptions } from "./benchmark-answer.js";

const callLimit = z.number().int().positive().safe();
const modelLabel = z.string().trim().min(1);
export const survivalPairOptions = baselineOptions.extend({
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
