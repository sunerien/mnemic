import { planMemoryAblation } from "./ablation-plan.js";
import { runEvaluation } from "./evaluation-cli.js";

await runEvaluation((input) => {
  if (process.argv.length !== 2) throw Error("STDIN_ONLY");
  return planMemoryAblation(input);
}, "INVALID_MEMORY_ABLATION_PLAN");
