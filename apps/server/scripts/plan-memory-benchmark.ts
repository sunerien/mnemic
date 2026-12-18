import { planMemoryBenchmark } from "./benchmark-preflight.js";
import { runEvaluation } from "./evaluation-cli.js";

await runEvaluation(planMemoryBenchmark, "INVALID_MEMORY_BENCHMARK_PLAN");
