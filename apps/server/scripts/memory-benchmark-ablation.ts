import { isDeepStrictEqual } from "node:util";
import { FeatureFlagsSchema, type FeatureFlags } from "@mnemic/shared/flags";
import { z } from "zod";
import { validateMemoryBenchmarkSubmission } from "./memory-benchmark-review.js";
import { scoreMemoryMetricRun } from "./memory-metrics.js";
import { benchmarkFlagOverridesSchema } from "./survival-pair-options.js";

const pair = z.object({ control: z.unknown(), variant: z.unknown() }).strict();
const flags = FeatureFlagsSchema.keyof().options;
const supported = flags.filter(
  (flag) =>
    flag === "read_time_resolution" || benchmarkFlagOverridesSchema.keyof().safeParse(flag).success,
);

function replayRegistry() {
  return { projects: new Set<string>(), traces: new Set<string>() };
}

function readArm(input: unknown, seen: ReturnType<typeof replayRegistry>) {
  const { draft, bundle } = validateMemoryBenchmarkSubmission(input);
  const { suite, mnemic, modelCallBudget } = draft;
  // Repeated questions within an arm can share a project. Different arms cannot.
  for (const row of mnemic.rows) {
    if (
      seen.projects.has(row.projectId.toLowerCase()) ||
      seen.traces.has(row.traceId.toLowerCase())
    )
      throw Error("REUSED_BENCHMARK_REPLAY");
  }
  for (const row of mnemic.rows) {
    seen.projects.add(row.projectId.toLowerCase());
    seen.traces.add(row.traceId.toLowerCase());
  }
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
    exposure: selectionExposure(mnemic.rows),
    // The full-context baseline's overflow does not remove a graded Mnemic answer.
    scores: scoreMemoryMetricRun(annotations),
  };
}

type Metric = Exclude<keyof ReturnType<typeof scoreMemoryMetricRun>, "schemaVersion">;

// A correction can replace the version of the same belief. Count repeats by version.
function selectionExposure(rows: { beliefVersionIds: string[] }[]) {
  const versions = rows.flatMap((row) => row.beliefVersionIds.map((id) => id.toLowerCase()));
  return {
    questionsWithSelections: rows.filter((row) => row.beliefVersionIds.length > 0).length,
    versionSelections: versions.length,
    repeatVersionSelections: versions.length - new Set(versions).size,
  };
}

export function compareMemoryBenchmarkAblation(input: unknown) {
  const parsed = pair.parse(input);
  const seen = replayRegistry();
  const control = readArm(parsed.control, seen);
  const { flag, ...result } = compareArms(control, readArm(parsed.variant, seen));
  return {
    schemaVersion: 1,
    settings: control.settings,
    flag,
    control: control.summary,
    ...result,
  };
}

type Arm = ReturnType<typeof readArm>;

function compareArms(control: Arm, variant: Arm) {
  if (!isDeepStrictEqual(control.settings, variant.settings)) {
    throw Error("MISMATCHED_BENCHMARK_SETTINGS");
  }
  const before = control.summary.flagsSnapshot.flags;
  const after = variant.summary.flagsSnapshot.flags;
  const changed = flags.filter((key) => before[key] !== after[key]);
  const [flag] = changed;
  if (changed.length !== 1 || !flag || !supported.includes(flag)) {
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
    flag,
    variant: variant.summary,
    ...(flag === "read_time_reinforcement"
      ? {
          selectionExposure: {
            control: control.exposure,
            variant: variant.exposure,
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

type Group = { control: Arm; variants: ReturnType<typeof compareArms>[] };

/** The first graded submission per retrieval profile is that profile's control. */
export async function compareMemoryBenchmarkMatrix(
  inputs: AsyncIterable<unknown> | Iterable<unknown>,
) {
  const seen = replayRegistry();
  const groups = new Map<string, Group>();
  const measured = new Set<keyof FeatureFlags>();
  let settings: Omit<Arm["settings"], "resolutionProfile"> | undefined;
  let baseline: FeatureFlags | undefined;
  for await (const input of inputs) {
    const arm = readArm(input, seen);
    const { resolutionProfile = "default", ...common } = arm.settings;
    settings ??= common;
    if (!isDeepStrictEqual(settings, common)) throw Error("MISMATCHED_BENCHMARK_SETTINGS");
    const group = groups.get(resolutionProfile);
    if (!group) {
      baseline ??= arm.summary.flagsSnapshot.flags;
      if (!isDeepStrictEqual(baseline, arm.summary.flagsSnapshot.flags))
        throw Error("MISMATCHED_BENCHMARK_CONTROL");
      groups.set(resolutionProfile, { control: arm, variants: [] });
      continue;
    }
    const row = compareArms(group.control, arm);
    if (measured.has(row.flag)) throw Error("DUPLICATE_BENCHMARK_FLAG");
    measured.add(row.flag);
    group.variants.push(row);
  }
  if (!settings || Array.from(groups.values()).some((group) => !group.variants.length))
    throw Error("INCOMPLETE_BENCHMARK_MATRIX");
  return {
    schemaVersion: 1,
    settings,
    missingFlags: supported.filter((flag) => !measured.has(flag)),
    unsupportedFlags: flags.filter((flag) => !supported.includes(flag)),
    groups: Array.from(groups.keys())
      .sort()
      .map((profile) => {
        const { control, variants } = groups.get(profile)!;
        return {
          profile,
          control: control.summary,
          variants: variants.sort((a, b) => flags.indexOf(a.flag) - flags.indexOf(b.flag)),
        };
      }),
  };
}
