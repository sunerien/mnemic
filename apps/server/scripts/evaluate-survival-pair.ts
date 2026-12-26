import { scoreSurvivalPair } from "./survival-pair-scoring.js";
import { runSurvivalReport } from "./survival-report-cli.js";

await runSurvivalReport(scoreSurvivalPair, "INVALID_MEMORY_SURVIVAL_PAIR");
