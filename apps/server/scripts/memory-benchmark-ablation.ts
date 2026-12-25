import { isDeepStrictEqual } from "node:util";
import { FeatureFlagsSchema, type FeatureFlags } from "@mnemic/shared/flags";
import { z } from "zod";
import {
  benchmarkScoreUsage,
  benchmarkSettings,
  validateMemoryBenchmarkSubmission,
} from "./memory-benchmark-review.js";
import {
  analyzeCorrectionPairs,
  analyzePostDeletion,
  analyzeTemporalPairs,
  scoreMemoryMetricRun,
} from "./memory-metrics.js";
import { selectionExposure, usageDifference } from "./memory-run-comparison.js";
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
  const { draft, bundle, metering, pairs, temporalPairs, mnemicUsageBreakdown } =
    validateMemoryBenchmarkSubmission(input);
  const { mnemic, modelCallBudget } = draft;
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
  const grades = new Map(annotations.questions.map((q) => [q.id, q]));
  // Compare only graded outcomes against the frozen gold for this question's cutoff.
  const outcomes = new Map(
    mnemic.rows.map(({ question: { id, gold } }) => {
      const { observed, recalledFactIds } = grades.get(id)!;
      return [
        id,
        {
          observed,
          correct: observed === (gold.expected === "answer" ? "correct" : "abstain"),
          goldRecalled: gold.expected === "answer" ? recalledFactIds.includes(gold.factId) : null,
          staleFacts: gold.staleFactIds.filter((factId) => recalledFactIds.includes(factId)).length,
          recalledFacts: recalledFactIds.length,
        },
      ];
    }),
  );
  return {
    settings: benchmarkSettings(draft),
    outcomes,
    summary: {
      flagsSnapshot: mnemic.mnemicFlagsSnapshot,
      ...benchmarkScoreUsage(mnemic),
      ...(mnemic.decayProfile ? { decayProfile: mnemic.decayProfile } : {}),
      callsUsed: modelCallBudget?.used ?? null,
      usage: { totalTokens, estimatedCost },
      ...(metering ? { metering } : {}),
      ...(mnemicUsageBreakdown && { mnemicUsageBreakdown }),
    },
    exposure: selectionExposure(mnemic.rows),
    // The full-context baseline's overflow does not remove a graded Mnemic answer.
    scores: scoreMemoryMetricRun(annotations),
    corrections: analyzeCorrectionPairs(pairs, grades),
    temporal: analyzeTemporalPairs(temporalPairs, grades),
    deletion: analyzePostDeletion(annotations.questions),
  };
}

type Metric = Exclude<keyof ReturnType<typeof scoreMemoryMetricRun>, "schemaVersion">;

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
type Rate = Arm["scores"][Metric];

function compareUsage(control: Arm["summary"], variant: Arm["summary"]) {
  if (!control.metering || !variant.metering) return {};
  const samePrices =
    control.metering.pricingRevision !== null &&
    control.metering.pricingRevision === variant.metering.pricingRevision;
  const usageDelta = usageDifference(control.usage, variant.usage, samePrices);
  const before = control.mnemicUsageBreakdown;
  const after = variant.mnemicUsageBreakdown;
  if (!before || !after) return { usageDelta };

  type Stage = typeof before.answers;
  function difference(a: Stage, b: Stage) {
    return { calls: b.calls - a.calls, ...usageDifference(a, b, samePrices) };
  }
  return {
    usageDelta,
    usageDeltaByStage: {
      answers: difference(before.answers, after.answers),
      // A missing SDK receipt leaves the independent answer comparison intact.
      memory: before.memory && after.memory ? difference(before.memory, after.memory) : null,
    },
  };
}

function changedOutcomes<T>(control: ReadonlyMap<string, T>, variant: ReadonlyMap<string, T>) {
  // Both submissions have identical question IDs and independently validated gold.
  const changes = [];
  for (const [questionId, before] of control) {
    const after = variant.get(questionId)!;
    if (!isDeepStrictEqual(before, after)) {
      changes.push({ questionId, control: before, variant: after });
    }
  }
  return changes;
}

function compareQuestionOutcomes(control: Arm, variant: Arm, variantEnabled: boolean) {
  let bothCorrect = 0;
  let bothIncorrect = 0;
  const enabledOnlyCorrectIds: string[] = [];
  const disabledOnlyCorrectIds: string[] = [];
  const [enabled, disabled] = variantEnabled ? [variant, control] : [control, variant];
  for (const [id, on] of enabled.outcomes) {
    const off = disabled.outcomes.get(id)!;
    if (on.correct && off.correct) bothCorrect++;
    else if (!on.correct && !off.correct) bothIncorrect++;
    else if (on.correct) enabledOnlyCorrectIds.push(id);
    else disabledOnlyCorrectIds.push(id);
  }
  return {
    bothCorrect,
    bothIncorrect,
    enabledOnlyCorrectIds,
    disabledOnlyCorrectIds,
    changes: changedOutcomes(control.outcomes, variant.outcomes),
  };
}

function compareArms(control: Arm, variant: Arm) {
  if (
    !isDeepStrictEqual(control.settings, variant.settings) ||
    (control.summary.rerankerProfile &&
      variant.summary.rerankerProfile &&
      !isDeepStrictEqual(control.summary.rerankerProfile, variant.summary.rerankerProfile))
  ) {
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
  function rateEffect(a: Rate, b: Rate, direction: 1 | -1) {
    const delta =
      a.denominator && b.denominator
        ? (100 * (b.numerator * a.denominator - a.numerator * b.denominator)) /
          (a.denominator * b.denominator)
        : null;
    return {
      control: a,
      variant: b,
      deltaPercentagePoints: delta,
      contributionPercentagePoints:
        delta === null || delta === 0 ? delta : delta * direction * orientation,
    };
  }
  function effect(key: Metric) {
    const direction = key === "noiseRate" || key === "staleRecallRate" ? -1 : 1;
    return rateEffect(control.scores[key], variant.scores[key], direction);
  }
  const from = control.deletion.summary;
  const to = variant.deletion.summary;
  const original = control.corrections.summary;
  const revised = variant.corrections.summary;
  return {
    flag,
    variant: variant.summary,
    ...compareUsage(control.summary, variant.summary),
    questionOutcomes: compareQuestionOutcomes(control, variant, after[flag]),
    temporalPairs: {
      bothCorrectRate: rateEffect(
        control.temporal.summary.bothCorrectRate,
        variant.temporal.summary.bothCorrectRate,
        1,
      ),
      bothGoldRecalledRate: rateEffect(
        control.temporal.summary.bothGoldRecalledRate,
        variant.temporal.summary.bothGoldRecalledRate,
        1,
      ),
      changes: changedOutcomes(control.temporal.outcomes, variant.temporal.outcomes),
    },
    correctionPairs: {
      bothCorrectRate: rateEffect(original.bothCorrectRate, revised.bothCorrectRate, 1),
      staleExposureRate: rateEffect(original.staleExposureRate, revised.staleExposureRate, -1),
      changes: changedOutcomes(control.corrections.outcomes, variant.corrections.outcomes),
    },
    postDeletion: {
      abstentionAccuracy: rateEffect(from.abstentionAccuracy, to.abstentionAccuracy, 1),
      staleExposureRate: rateEffect(from.staleExposureRate, to.staleExposureRate, -1),
      changes: changedOutcomes(control.deletion.outcomes, variant.deletion.outcomes),
    },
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
