import { planMemoryBenchmark } from "./benchmark-preflight.js";
import { measureBenchmarkContexts } from "./context-baselines.js";
import { runEvaluation } from "./evaluation-cli.js";

await runEvaluation(async (input) => {
  const args = process.argv.slice(2);
  const plan = planMemoryBenchmark(input);
  if (!args.length) return plan;
  if (args.length !== 1 || args[0] !== "--split-context") throw Error("INVALID_ARGUMENTS");

  const { loadEvaluationCounter } = await import("./evaluation-counter.js");
  const counter = loadEvaluationCounter(plan.options.generationModel);
  const { prompts: rows, comparisonRisks } = await measureBenchmarkContexts(plan.options, counter);

  // Each independent run replays its own project prefixes. Never allocate the cap twice.
  function cohort(overflow: boolean) {
    const questionIds = rows
      .filter((row) => row.overflow === overflow)
      .map((row) => row.questionId);
    if (!questionIds.length) return null;
    const { budget } = planMemoryBenchmark({ options: { ...plan.options, questionIds } });
    return { questionIds, minimumCalls: budget.minimum.calls };
  }

  const fit = cohort(false);
  const overflow = cohort(true);
  const calls = (fit?.minimumCalls ?? 0) + (overflow?.minimumCalls ?? 0);
  const { limit, minimum } = plan.budget;
  return {
    ...plan,
    fullContext: {
      tokenCounter: counter.tokenCounter,
      prompts: rows.map(({ questionId, inputTokens }) => ({ questionId, inputTokens })),
      comparisonRisks,
      fit,
      overflow,
      splitMinimum: {
        calls,
        additionalCalls: calls - minimum.calls,
        shortfall: limit === null ? null : Math.max(0, calls - limit),
      },
    },
  };
}, "INVALID_MEMORY_BENCHMARK_PLAN");
