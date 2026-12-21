import { runEvaluation } from "./evaluation-cli.js";
import { memoryComparisonCsv } from "./memory-comparison-csv.js";
import { compareMemoryRuns } from "./memory-run-comparison.js";

await runEvaluation(compareMemoryRuns, "INVALID_MEMORY_RUN_COMPARISON", memoryComparisonCsv);
