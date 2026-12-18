import { runEvaluationMatrix } from "./evaluation-cli.js";
import { compareSurvivalMatrix } from "./survival-matrix.js";

await runEvaluationMatrix(compareSurvivalMatrix, "INVALID_MEMORY_SURVIVAL_MATRIX");
