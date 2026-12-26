import { runEvaluation } from "./evaluation-cli.js";
import {
  reportFromSubmission,
  validateMemoryBenchmarkSubmission,
  verifyBenchmarkContext,
} from "./memory-benchmark-review.js";
import { memoryComparisonCsv } from "./memory-comparison-csv.js";

const args = process.argv.slice(2);
const verify = args.indexOf("--verify-context");
// Leave duplicates and other unknown arguments for the normal format check.
if (verify !== -1) args.splice(verify, 1);

await runEvaluation(
  async (input) => {
    const submission = validateMemoryBenchmarkSubmission(input);
    if (verify !== -1) {
      const { loadEvaluationCounter } = await import("./evaluation-counter.js");
      const { draft } = submission;
      verifyBenchmarkContext(draft, loadEvaluationCounter(draft.suite.generationModel));
    }
    return reportFromSubmission(submission);
  },
  "INVALID_MEMORY_BENCHMARK_REPORT",
  (report) => memoryComparisonCsv(report.comparison),
  args,
);
