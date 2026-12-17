import { runEvaluation } from "./evaluation-cli.js";
import { prepareMemoryBenchmarkReview } from "./memory-benchmark-review.js";

await runEvaluation(prepareMemoryBenchmarkReview, "INVALID_MEMORY_BENCHMARK_REVIEW");
