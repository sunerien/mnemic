import { runEvaluationMatrix } from "./evaluation-cli.js";
import { compareMemoryBenchmarkMatrix } from "./memory-benchmark-ablation.js";

await runEvaluationMatrix(compareMemoryBenchmarkMatrix, "INVALID_MEMORY_BENCHMARK_MATRIX");
