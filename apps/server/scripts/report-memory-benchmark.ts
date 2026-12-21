import { runEvaluation } from "./evaluation-cli.js";
import { buildMemoryBenchmarkReport } from "./memory-benchmark-review.js";
import { memoryComparisonCsv } from "./memory-comparison-csv.js";

await runEvaluation(buildMemoryBenchmarkReport, "INVALID_MEMORY_BENCHMARK_REPORT", (report) =>
  memoryComparisonCsv(report.comparison),
);
