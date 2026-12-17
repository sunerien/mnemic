import { runEvaluation } from "./evaluation-cli.js";
import { compareMemoryBenchmarkAblation } from "./memory-benchmark-ablation.js";

await runEvaluation(compareMemoryBenchmarkAblation, "INVALID_MEMORY_BENCHMARK_ABLATION");
