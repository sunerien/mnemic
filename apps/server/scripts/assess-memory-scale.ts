import { runEvaluation } from "./evaluation-cli.js";
import { assessMemoryScale } from "./memory-scale-acceptance.js";

await runEvaluation(assessMemoryScale, "INVALID_MEMORY_SCALE_COMPARISON");
