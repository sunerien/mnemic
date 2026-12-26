import { isAbsolute } from "node:path";
import { z } from "zod";
import { loadIdentifiedLocalTokenizer } from "../src/retrieval/local-tokenizer.js";
import type { Message } from "./benchmark-answer.js";
import { counterAlgorithm, tokenCounterSchema } from "./benchmark-token-counter.js";

const asset = z.string().refine(isAbsolute);
const tokenizerSchema = tokenCounterSchema
  .pick({ perMessageTokens: true, replyTokens: true })
  .extend({
    modelId: z.string().min(1),
    tokenizerFile: asset,
    tokenizerConfigFile: asset,
  })
  .strict();

export function loadEvaluationCounter(modelId: string) {
  const binding = tokenizerSchema.parse(JSON.parse(process.env.MNEMIC_EVAL_TOKENIZER_JSON ?? ""));
  if (binding.modelId !== modelId) throw Error("TOKENIZER_MODEL_MISMATCH");
  const { tokenizerFile, tokenizerConfigFile, perMessageTokens, replyTokens } = binding;
  const { count, tokenizerSha256, tokenizerConfigSha256 } = loadIdentifiedLocalTokenizer(
    tokenizerFile,
    tokenizerConfigFile,
  );
  const countMessageTokens = (m: Message) => perMessageTokens + count(m.role) + count(m.content);
  return {
    countMessageTokens,
    tokenCounter: {
      algorithm: counterAlgorithm,
      tokenizerSha256,
      tokenizerConfigSha256,
      perMessageTokens,
      replyTokens,
    },
    countInputTokens: (messages: readonly Message[]) =>
      messages.reduce((sum, m) => sum + countMessageTokens(m), replyTokens),
  };
}
