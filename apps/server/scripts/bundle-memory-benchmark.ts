import { runEvaluation } from "./evaluation-cli.js";
import { buildMemoryBenchmarkBundle } from "./memory-benchmark-review.js";

await runEvaluation(buildMemoryBenchmarkBundle, "INVALID_MEMORY_BENCHMARK_BUNDLE");
