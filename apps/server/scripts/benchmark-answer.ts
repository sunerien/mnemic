import { z } from "zod";

export type Message = Readonly<{ role: "system" | "user"; content: string }>;
export type ContextModel = {
  countInputTokens(messages: readonly Message[]): number | Promise<number>;
  answer(messages: readonly Message[]): string | Promise<string>;
};

export const baselineOptions = z
  .object({
    inputTokenBudget: z.number().int().positive().safe(),
    questionIds: z
      .array(z.string())
      .min(1)
      .refine((ids) => new Set(ids).size === ids.length)
      .optional(),
  })
  .strict();

export async function measurePrompt(
  model: Pick<ContextModel, "countInputTokens">,
  inputMessages: readonly Message[],
  inputTokenBudget: number,
) {
  const messages = Object.freeze(inputMessages.map((message) => Object.freeze(message)));
  const inputTokens = await model.countInputTokens(messages);
  if (!Number.isSafeInteger(inputTokens) || inputTokens <= 0) {
    throw Error("INVALID_CONTEXT_TOKEN_COUNT");
  }
  return { messages, inputTokens, overflow: inputTokens > inputTokenBudget };
}

export async function answerWithBudget(
  model: ContextModel,
  inputMessages: readonly Message[],
  inputTokenBudget: number,
) {
  const { messages, inputTokens, overflow } = await measurePrompt(
    model,
    inputMessages,
    inputTokenBudget,
  );
  if (overflow) {
    return { status: "context-overflow" as const, inputTokens };
  }
  return { status: "answered" as const, inputTokens, answer: await model.answer(messages) };
}
