import { runEvaluation } from "./evaluation-cli.js";
import { buildMemoryBaselineBundle } from "./memory-baseline-bundle.js";

await runEvaluation(buildMemoryBaselineBundle, "INVALID_MEMORY_BASELINE_BUNDLE");
