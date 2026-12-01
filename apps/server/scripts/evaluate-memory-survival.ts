import { runEvaluation } from "./evaluation-cli.js";
import { scoreMemorySurvival } from "./memory-survival-scoring.js";

await runEvaluation(scoreMemorySurvival, "INVALID_MEMORY_SURVIVAL_EVALUATION");
