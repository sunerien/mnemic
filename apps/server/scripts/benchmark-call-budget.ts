import type { ContextModel } from "./benchmark-answer.js";

export function createModelCallBudget(limit: number, scope: "SURVIVAL" | "BENCHMARK") {
  let used = 0;
  let denied = false;

  function throwIfDenied() {
    if (denied) throw Error(scope + "_MODEL_CALL_BUDGET_EXHAUSTED");
  }

  async function admit(signal?: AbortSignal) {
    signal?.throwIfAborted();
    if (used >= limit) denied = true;
    throwIfDenied();
    used++;
  }

  return {
    admit,
    throwIfDenied,
    summary: () => ({ limit, used }),
  };
}

export type ModelCallBudget = ReturnType<typeof createModelCallBudget>;

export function guardBenchmarkAnswers(model: ContextModel, budget: ModelCallBudget): ContextModel {
  return {
    countInputTokens: (messages) => model.countInputTokens(messages),
    answer: async (messages) => {
      await budget.admit();
      return model.answer(messages);
    },
  };
}
