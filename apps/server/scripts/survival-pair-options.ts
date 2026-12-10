import { z } from "zod";
import { baselineOptions } from "./benchmark-answer.js";

const modelLabel = z.string().trim().min(1);
export const survivalPairOptions = baselineOptions.extend({
  topK: z.number().int().positive().safe(),
  generationModel: modelLabel,
  embeddingModel: modelLabel,
  extractionModel: modelLabel,
  seed: z.number().int().safe(),
});
