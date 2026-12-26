import { scoreSurvivalBatch } from "./survival-batch.js";
import { runSurvivalReport } from "./survival-report-cli.js";

await runSurvivalReport(scoreSurvivalBatch, "INVALID_MEMORY_SURVIVAL_BATCH");
