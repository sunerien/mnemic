import { runEvaluation } from "./evaluation-cli.js";
import { buildMemoryBenchmarkReport } from "./memory-benchmark-review.js";

await runEvaluation(buildMemoryBenchmarkReport, "INVALID_MEMORY_BENCHMARK_REPORT");
