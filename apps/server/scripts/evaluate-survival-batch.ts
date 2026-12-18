import { runEvaluation } from "./evaluation-cli.js";
import { scoreSurvivalBatch } from "./survival-batch.js";

await runEvaluation(scoreSurvivalBatch, "INVALID_MEMORY_SURVIVAL_BATCH");
