import { runEvaluation } from "./evaluation-cli.js";
import { prepareSurvivalReview } from "./survival-pair-scoring.js";

await runEvaluation(prepareSurvivalReview, "INVALID_MEMORY_SURVIVAL_REVIEW");
