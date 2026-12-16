import { runEvaluation } from "./evaluation-cli.js";
import { prepareMemoryBaselineReview } from "./memory-baseline-review.js";

await runEvaluation(prepareMemoryBaselineReview, "INVALID_MEMORY_BASELINE_REVIEW");
