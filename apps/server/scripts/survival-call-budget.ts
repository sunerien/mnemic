export function createSurvivalCallBudget(limit: number) {
  let used = 0;
  let denied = false;

  function throwIfDenied() {
    if (denied) throw Error("SURVIVAL_MODEL_CALL_BUDGET_EXHAUSTED");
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

export type SurvivalCallBudget = ReturnType<typeof createSurvivalCallBudget>;
