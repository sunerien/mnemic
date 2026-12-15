import { runEvaluation } from "./evaluation-cli.js";
import { compareSurvivalAblation } from "./survival-ablation.js";

await runEvaluation(compareSurvivalAblation, "INVALID_MEMORY_SURVIVAL_ABLATION");
