import { planMemoryBenchmark, splitMemoryBenchmark } from "./benchmark-preflight.js";
import { runEvaluation } from "./evaluation-cli.js";

await runEvaluation(async (input) => {
  const args = process.argv.slice(2);
  const plan = planMemoryBenchmark(input);
  if (!args.length) return plan;
  if (args.length !== 1 || args[0] !== "--split-context") throw Error("INVALID_ARGUMENTS");

  const { loadEvaluationCounter } = await import("./evaluation-counter.js");
  return splitMemoryBenchmark(plan, loadEvaluationCounter(plan.options.generationModel));
}, "INVALID_MEMORY_BENCHMARK_PLAN");
