import { isDeepStrictEqual } from "node:util";
import { FeatureFlagsSchema } from "@mnemic/shared/flags";
import { z } from "zod";
import { validateMemoryBenchmarkSubmission } from "./memory-benchmark-review.js";
import { scoreMemoryMetricRun } from "./memory-metrics.js";
import { benchmarkFlagOverridesSchema } from "./survival-pair-options.js";

const pair = z.object({ control: z.unknown(), variant: z.unknown() }).strict();

function readArm(input: unknown) {
  const { draft, bundle } = validateMemoryBenchmarkSubmission(input);
  const { suite, mnemic, modelCallBudget } = draft;
  const { annotations, totalTokens, estimatedCost } = bundle.runs.find(
    (row) => row.method === "mnemic",
  )!;
  return {
    settings: {
      schemaVersion: suite.schemaVersion,
      ...(mnemic.resolutionProfile ? { resolutionProfile: mnemic.resolutionProfile } : {}),
      datasetId: suite.datasetId,
      questionIds: suite.questionIds,
      generationModel: suite.generationModel,
      embeddingModel: suite.embeddingModel,
      extractionModel: mnemic.extractionModel,
      mem0ExtractionModel: suite.mem0ExtractionModel,
      mem0ClassificationModel: suite.mem0ClassificationModel,
      inputTokenBudget: suite.inputTokenBudget,
      windowSessionCount: suite.windowSessionCount,
      candidateLimit: suite.candidateLimit,
      topK: suite.topK,
      seed: suite.seed,
      modelCallLimit: modelCallBudget?.limit ?? null,
    },
    summary: {
      flagsSnapshot: mnemic.mnemicFlagsSnapshot,
      callsUsed: modelCallBudget?.used ?? null,
      usage: { totalTokens, estimatedCost },
    },
    rows: mnemic.rows,
    // The full-context baseline's overflow does not remove a graded Mnemic answer.
    scores: scoreMemoryMetricRun(annotations),
  };
}

type Metric = Exclude<keyof ReturnType<typeof scoreMemoryMetricRun>, "schemaVersion">;

// A correction can replace the version of the same belief. Count repeats by version.
function selectionExposure(rows: ReturnType<typeof readArm>["rows"]) {
  const versions = rows.flatMap((row) => row.beliefVersionIds.map((id) => id.toLowerCase()));
  return {
    questionsWithSelections: rows.filter((row) => row.beliefVersionIds.length > 0).length,
    versionSelections: versions.length,
    repeatVersionSelections: versions.length - new Set(versions).size,
  };
}

export function compareMemoryBenchmarkAblation(input: unknown) {
  const parsed = pair.parse(input);
  const control = readArm(parsed.control);
  const variant = readArm(parsed.variant);
  if (!isDeepStrictEqual(control.settings, variant.settings)) {
    throw Error("MISMATCHED_BENCHMARK_SETTINGS");
  }
  const projects = new Set(control.rows.map((row) => row.projectId.toLowerCase()));
  const traces = new Set(control.rows.map((row) => row.traceId.toLowerCase()));
  if (
    variant.rows.some(
      (row) => projects.has(row.projectId.toLowerCase()) || traces.has(row.traceId.toLowerCase()),
    )
  ) {
    throw Error("REUSED_BENCHMARK_REPLAY");
  }
  const before = control.summary.flagsSnapshot.flags;
  const after = variant.summary.flagsSnapshot.flags;
  const changed = FeatureFlagsSchema.keyof().options.filter((key) => before[key] !== after[key]);
  const [flag] = changed;
  if (
    changed.length !== 1 ||
    !flag ||
    (flag !== "read_time_resolution" &&
      !benchmarkFlagOverridesSchema.keyof().safeParse(flag).success)
  ) {
    throw Error("INVALID_BENCHMARK_ABLATION_FLAG");
  }

  // Normalize the effect to enabled vs disabled, with positive always favorable.
  const orientation = after[flag] ? 1 : -1;
  function effect(key: Metric) {
    const a = control.scores[key];
    const b = variant.scores[key];
    const delta =
      a.denominator && b.denominator
        ? (100 * (b.numerator * a.denominator - a.numerator * b.denominator)) /
          (a.denominator * b.denominator)
        : null;
    const direction = key === "noiseRate" || key === "staleRecallRate" ? -1 : 1;
    return {
      control: a,
      variant: b,
      deltaPercentagePoints: delta,
      contributionPercentagePoints:
        delta === null || delta === 0 ? delta : delta * direction * orientation,
    };
  }
  return {
    schemaVersion: 1,
    settings: control.settings,
    flag,
    control: control.summary,
    variant: variant.summary,
    ...(flag === "read_time_reinforcement"
      ? {
          selectionExposure: {
            control: selectionExposure(control.rows),
            variant: selectionExposure(variant.rows),
          },
        }
      : {}),
    metrics: {
      writePrecision: effect("writePrecision"),
      noiseRate: effect("noiseRate"),
      conflictResolutionAccuracy: effect("conflictResolutionAccuracy"),
      temporalAccuracy: effect("temporalAccuracy"),
      staleRecallRate: effect("staleRecallRate"),
      abstentionAccuracy: effect("abstentionAccuracy"),
    },
  };
}
