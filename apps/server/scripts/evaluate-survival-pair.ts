import { runEvaluation } from "./evaluation-cli.js";
import { scoreSurvivalPair } from "./survival-pair-scoring.js";

await runEvaluation(scoreSurvivalPair, "INVALID_MEMORY_SURVIVAL_PAIR");
