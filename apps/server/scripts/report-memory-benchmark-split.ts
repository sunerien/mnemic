import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { planMemoryBenchmark, splitMemoryBenchmark } from "./benchmark-preflight.js";
import { runEvaluationMatrix } from "./evaluation-cli.js";
import {
  registerBenchmarkReplay,
  replayRegistry,
  reportFromSubmission,
  validateMemoryBenchmarkSubmission,
} from "./memory-benchmark-review.js";
import { benchmarkResolutionProfile } from "./survival-pair-options.js";

await runEvaluationMatrix(async (inputs) => {
  const records: unknown[] = [];
  for await (const record of inputs) {
    if (records.length === 3) throw Error("EXTRA_RECORD");
    records.push(record);
  }
  if (records.length !== 3) throw Error("MISSING_RECORD");

  // Derive the partition from the frozen histories and local assets, never from reported counts.
  const original = z.object({ options: z.unknown() }).parse(records[0]);
  const plan = await splitMemoryBenchmark(planMemoryBenchmark(original));
  const { fullContext, options } = plan;
  if (!isDeepStrictEqual(plan, records[0]) || !fullContext.fit || !fullContext.overflow)
    throw Error("INVALID_SPLIT_PLAN");

  const { maxModelCalls, resolutionExperiment, mnemicFlagOverrides, ...settings } = options;
  const counts = new Map(fullContext.prompts.map((row) => [row.questionId, row.inputTokens]));
  const seen = replayRegistry();
  function cohort(input: unknown, group: NonNullable<typeof fullContext.fit>) {
    const submission = validateMemoryBenchmarkSubmission(input);
    const { mnemic, suite } = submission.draft;
    registerBenchmarkReplay(seen, mnemic);
    const report = reportFromSubmission(submission);
    if (report.callsUsed !== null && report.callsUsed < group.minimumCalls)
      throw Error("IMPOSSIBLE_SPLIT_USAGE");
    const expected = {
      ...settings,
      schemaVersion: plan.schemaVersion,
      datasetId: plan.datasetId,
      questionIds: group.questionIds,
      tokenCounter: fullContext.tokenCounter,
      ...(resolutionExperiment && { resolutionProfile: benchmarkResolutionProfile.id }),
      // Each group has a fresh allocation, independent of the original single-run cap.
      modelCallLimit: report.settings.modelCallLimit,
    };
    const { flags } = report.flagsSnapshot;
    const expectedFlags = {
      ...flags,
      ...mnemicFlagOverrides,
      read_time_resolution: resolutionExperiment === "read",
      read_time_reinforcement: mnemicFlagOverrides?.read_time_reinforcement === true,
      reranker: mnemicFlagOverrides?.reranker === true,
      decay: mnemicFlagOverrides?.decay === true,
    };
    if (!isDeepStrictEqual(report.settings, expected) || !isDeepStrictEqual(flags, expectedFlags))
      throw Error("INCOMPATIBLE_SPLIT_SETTINGS");
    for (const row of suite.rows) {
      if (row.baseline === "full-context" && row.inputTokens !== counts.get(row.questionId))
        throw Error("INVALID_FULL_CONTEXT_COUNT");
    }
    return report;
  }

  const fit = cohort(records[1], fullContext.fit);
  const overflow = cohort(records[2], fullContext.overflow);
  if (
    !isDeepStrictEqual(fit.flagsSnapshot.flags, overflow.flagsSnapshot.flags) ||
    !isDeepStrictEqual(fit.rerankerProfile, overflow.rerankerProfile)
  )
    throw Error("INCOMPATIBLE_SPLIT_REPLAYS");

  function total(a: number | null, b: number | null) {
    return a === null || b === null ? null : String(BigInt(a) + BigInt(b));
  }
  return {
    schemaVersion: 1,
    questionIds: [...counts.keys()],
    modelCalls: {
      plannedLimit: maxModelCalls ?? null,
      allocated: total(fit.settings.modelCallLimit, overflow.settings.modelCallLimit),
      used: total(fit.callsUsed, overflow.callsUsed),
    },
    fit,
    overflow,
  };
}, "INVALID_MEMORY_BENCHMARK_SPLIT_REPORT");
