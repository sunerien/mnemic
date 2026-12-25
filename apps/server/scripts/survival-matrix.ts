import { isDeepStrictEqual } from "node:util";
import { FeatureFlagsSchema, type FeatureFlags } from "@mnemic/shared/flags";
import {
  compareExposure,
  compareSurvivalProbes,
  supportedSurvivalFlags,
  survivalAblationFlag,
  survivalExposure,
} from "./survival-ablation.js";
import { createMatchedBatchReader, survivalUsageDelta } from "./survival-batch.js";
import { summarizeSurvivalProbes } from "./survival-pair-scoring.js";

const flags = FeatureFlagsSchema.keyof().options;

function readArm(read: ReturnType<typeof createMatchedBatchReader>, input: unknown) {
  const {
    settings: armSettings,
    metadata,
    validated,
    metering,
  } = read(Array.isArray(input) ? input : [input]);
  // Decay and Score metadata belong to their enabled arms.
  const { decayProfile, rerankerProfile: _reranker, ...settings } = armSettings;
  const { checkpoints, probes, pair } = validated;
  // Do not keep answers, evidence or the parsed submission while reading the next line.
  const probesByCheckpoint = checkpoints.map((checkpoint) => ({
    checkpoint,
    ids: probes.filter((p) => p.question.checkpoint === checkpoint).map((p) => p.question.id),
  }));
  return {
    settings,
    metadata: { ...metadata, ...(decayProfile ? { decayProfile } : {}) },
    metering,
    probesByCheckpoint,
    grades: summarizeSurvivalProbes(validated),
    exposure: survivalExposure(pair.rows),
  };
}
type Arm = ReturnType<typeof readArm>;
type Variant = Arm & { flag: keyof FeatureFlags };
type Profile = "default" | NonNullable<Arm["settings"]["resolutionProfile"]>;
type Group = { profile: Profile; control: Arm; variants: Variant[] };
type Inputs = AsyncIterable<unknown> | Iterable<unknown>;

// All effects in a report use the same eligible questions, including across profiles.
function selectCheckpoint({ checkpoint, ids }: Arm["probesByCheckpoint"][number], groups: Group[]) {
  const arms = groups.flatMap(({ profile, control, variants }) => {
    const prefix = groups.length > 1 ? profile + ":" : "";
    return [
      { flag: prefix + "control", grades: control.grades },
      ...variants.map(({ flag, grades }) => ({ flag: prefix + flag, grades })),
    ];
  });
  const includedIds: string[] = [];
  const excluded = [];
  for (const questionId of ids) {
    const ungraded: string[] = [];
    const contextOverflow: string[] = [];
    for (const { flag, grades } of arms) {
      const outcome = grades.get(questionId)!.outcome;
      if (outcome === "ungraded") ungraded.push(flag);
      if (outcome === "context-overflow") contextOverflow.push(flag);
    }
    if (ungraded.length || contextOverflow.length)
      excluded.push({ questionId, ungraded, contextOverflow });
    else includedIds.push(questionId);
  }
  return {
    checkpoint,
    selectedQuestions: ids.length,
    jointlyGradedQuestions: includedIds.length,
    includedIds,
    excluded,
  };
}

function scoreGroup({ control, variants }: Group, includedIds: string[]) {
  const n = includedIds.length;
  const percent = (count: number) => (n === 0 ? null : (100 * count) / n);
  const controlCorrect = includedIds.filter(
    (id) => control.grades.get(id)!.outcome === "correct",
  ).length;
  return {
    controlCorrect,
    controlAccuracyPercent: percent(controlCorrect),
    variants: variants.map(({ flag, metadata, grades }) => {
      const { gains, losses, probeChanges } = compareSurvivalProbes(
        includedIds,
        control.grades,
        grades,
      );
      const delta = gains.length - losses.length;
      const variantCorrect = controlCorrect + delta;
      return {
        flag,
        variantCorrect,
        variantAccuracyPercent: percent(variantCorrect),
        deltaPercentagePoints: percent(delta),
        contributionPercentagePoints: percent(
          metadata.mnemicFlags[flag] ? delta : losses.length - gains.length,
        ),
        gains,
        losses,
        probeChanges,
      };
    }),
  };
}

async function collectGroups(inputs: Inputs, mode: "single" | "both") {
  // A single registry checks the batch layout and rejects reused database IDs across all runs.
  const read = createMatchedBatchReader();
  const byProfile = new Map<Profile, Group>();
  const measured = new Set<keyof FeatureFlags>();
  let settings: Omit<Arm["settings"], "resolutionProfile"> | undefined;
  let controlFlags: FeatureFlags | undefined;
  for await (const input of inputs) {
    const arm = readArm(read, input);
    const { resolutionProfile = "default", ...common } = arm.settings;
    settings ??= common;
    if (!isDeepStrictEqual(settings, common)) throw Error("MISMATCHED_SURVIVAL_ABLATION_RUNS");
    const group = byProfile.get(resolutionProfile);
    if (!group) {
      if (mode === "single" && byProfile.size) throw Error("MISMATCHED_SURVIVAL_ABLATION_RUNS");
      controlFlags ??= arm.metadata.mnemicFlags;
      if (!isDeepStrictEqual(controlFlags, arm.metadata.mnemicFlags))
        throw Error("MISMATCHED_SURVIVAL_CONTROL");
      byProfile.set(resolutionProfile, { profile: resolutionProfile, control: arm, variants: [] });
      continue;
    }
    if (
      group.control.metadata.rerankerProfile &&
      arm.metadata.rerankerProfile &&
      !isDeepStrictEqual(group.control.metadata.rerankerProfile, arm.metadata.rerankerProfile)
    )
      throw Error("MISMATCHED_SURVIVAL_ABLATION_RUNS");
    const flag = survivalAblationFlag(
      group.control.metadata.mnemicFlags,
      arm.metadata.mnemicFlags,
      arm.settings.resolutionProfile,
    );
    if (measured.has(flag)) throw Error("DUPLICATE_SURVIVAL_FLAG");
    measured.add(flag);
    group.variants.push({ ...arm, flag });
  }
  const groups = Array.from(byProfile.keys())
    .sort()
    .map((profile) => byProfile.get(profile)!);
  if (
    !settings ||
    (mode === "both" && groups.length !== 2) ||
    groups.some((group) => !group.variants.length)
  )
    throw Error("INCOMPLETE_SURVIVAL_MATRIX");
  for (const { variants } of groups)
    variants.sort((a, b) => flags.indexOf(a.flag) - flags.indexOf(b.flag));
  const supported = new Set(
    groups.flatMap(({ control }) => supportedSurvivalFlags(control.settings.resolutionProfile)),
  );
  const checkpoints = groups[0]!.control.probesByCheckpoint.map((probes) =>
    selectCheckpoint(probes, groups),
  );
  return {
    settings,
    groups,
    checkpoints,
    missingFlags: flags.filter((flag) => supported.has(flag) && !measured.has(flag)),
    unsupportedFlags: flags.filter((flag) => !supported.has(flag)),
  };
}

function summarizeGroup({ control, variants }: Group) {
  return {
    control: control.metadata,
    variants: variants.map(({ flag, metadata, metering, exposure }) => ({
      flag,
      ...metadata,
      ...(flag === "read_time_reinforcement" ? compareExposure(control.exposure, exposure) : {}),
      ...survivalUsageDelta(control.metering, metering),
    })),
  };
}

export async function compareSurvivalMatrix(inputs: Inputs) {
  const { groups, checkpoints, missingFlags, unsupportedFlags } = await collectGroups(
    inputs,
    "single",
  );
  const group = groups[0]!;
  return {
    schemaVersion: 1,
    settings: group.control.settings,
    ...summarizeGroup(group),
    missingFlags,
    unsupportedFlags,
    checkpoints: checkpoints.map((row) => ({ ...row, ...scoreGroup(group, row.includedIds) })),
  };
}

export async function compareSurvivalProfiles(inputs: Inputs) {
  const { groups, checkpoints, settings, missingFlags, unsupportedFlags } = await collectGroups(
    inputs,
    "both",
  );
  return {
    schemaVersion: 1,
    settings,
    groups: groups.map((group) => ({ profile: group.profile, ...summarizeGroup(group) })),
    missingFlags,
    unsupportedFlags,
    checkpoints: checkpoints.map((row) => ({
      ...row,
      groups: groups.map((group) => ({
        profile: group.profile,
        ...scoreGroup(group, row.includedIds),
      })),
    })),
  };
}
