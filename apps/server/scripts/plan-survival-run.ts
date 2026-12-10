import { runEvaluation } from "./evaluation-cli.js";
import { planSurvivalRun } from "./survival-preflight.js";

await runEvaluation(planSurvivalRun, "INVALID_MEMORY_SURVIVAL_PLAN");
