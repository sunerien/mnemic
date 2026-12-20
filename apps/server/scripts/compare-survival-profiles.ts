import { runEvaluationMatrix } from "./evaluation-cli.js";
import { compareSurvivalProfiles } from "./survival-matrix.js";

await runEvaluationMatrix(compareSurvivalProfiles, "INVALID_MEMORY_SURVIVAL_PROFILES");
