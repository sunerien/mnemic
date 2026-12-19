import { isDeepStrictEqual } from "node:util";
import { FeatureFlagsSchema, type FeatureFlags } from "@mnemic/shared/flags";
import { compareExposure, survivalAblationFlag, survivalExposure } from "./survival-ablation.js";
import { createMatchedBatchReader, survivalUsageDelta } from "./survival-batch.js";
import { survivalFlagOverridesSchema } from "./survival-pair-options.js";
import { validateGradedSurvivalPair } from "./survival-pair-scoring.js";

const flags = FeatureFlagsSchema.keyof().options;
const supported = survivalFlagOverridesSchema.keyof().options;

function readArm(read: ReturnType<typeof createMatchedBatchReader>, input: unknown) {
  const { settings, metadata, submission, metering } = read(Array.isArray(input) ? input : [input]);
  const { outcomes, checkpoints, probes, pair } = validateGradedSurvivalPair(submission);
  // Do not keep answers, evidence or the parsed submission while reading the next line.
  const groups = checkpoints.map((checkpoint) => ({
    checkpoint,
    ids: probes.filter((p) => p.question.checkpoint === checkpoint).map((p) => p.question.id),
  }));
  return {
    settings,
    metadata,
    metering,
    groups,
    grades: outcomes.mnemic,
    exposure: survivalExposure(pair.rows),
  };
}
type Arm = ReturnType<typeof readArm>;
type Variant = Arm & { flag: keyof FeatureFlags };

function compareCheckpoint(
  { checkpoint, ids }: Arm["groups"][number],
  control: Arm,
  variants: Variant[],
) {
  const arms = [{ flag: "control", grades: control.grades }, ...variants];
  const includedIds: string[] = [];
  const excluded = [];
  for (const questionId of ids) {
    const ungraded: string[] = [];
    const contextOverflow: string[] = [];
    for (const { flag, grades } of arms) {
      const outcome = grades.get(questionId);
      if (outcome === undefined) ungraded.push(flag);
      if (outcome === "context-overflow") contextOverflow.push(flag);
    }
    if (ungraded.length || contextOverflow.length)
      excluded.push({ questionId, ungraded, contextOverflow });
    else includedIds.push(questionId);
  }
  const n = includedIds.length;
  const percent = (count: number) => (n === 0 ? null : (100 * count) / n);
  const correct = (id: string) => control.grades.get(id) === "correct";
  const controlCorrect = includedIds.filter(correct).length;
  return {
    checkpoint,
    selectedQuestions: ids.length,
    jointlyGradedQuestions: n,
    includedIds,
    excluded,
    controlCorrect,
    controlAccuracyPercent: percent(controlCorrect),
    variants: variants.map(({ flag, metadata, grades }) => {
      const gains = includedIds.filter((id) => !correct(id) && grades.get(id) === "correct");
      const losses = includedIds.filter((id) => correct(id) && grades.get(id) !== "correct");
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
      };
    }),
  };
}

export async function compareSurvivalMatrix(inputs: AsyncIterable<unknown> | Iterable<unknown>) {
  const read = createMatchedBatchReader();
  let control: Arm | undefined;
  const variants: Variant[] = [];
  for await (const input of inputs) {
    const arm = readArm(read, input);
    if (!control) {
      control = arm;
      continue;
    }
    if (!isDeepStrictEqual(control.settings, arm.settings))
      throw Error("MISMATCHED_SURVIVAL_ABLATION_RUNS");
    const flag = survivalAblationFlag(control.metadata.mnemicFlags, arm.metadata.mnemicFlags);
    if (variants.some((row) => row.flag === flag)) throw Error("DUPLICATE_SURVIVAL_FLAG");
    variants.push({ ...arm, flag });
  }
  if (!control || variants.length === 0) throw Error("INCOMPLETE_SURVIVAL_MATRIX");
  variants.sort((a, b) => flags.indexOf(a.flag) - flags.indexOf(b.flag));
  const baseline = control;
  return {
    schemaVersion: 1,
    settings: baseline.settings,
    control: baseline.metadata,
    variants: variants.map(({ flag, metadata, metering, exposure }) => ({
      flag,
      ...metadata,
      ...(flag === "read_time_reinforcement" ? compareExposure(baseline.exposure, exposure) : {}),
      ...survivalUsageDelta(baseline.metering, metering),
    })),
    missingFlags: supported.filter((flag) => !variants.some((v) => v.flag === flag)),
    unsupportedFlags: flags.filter(
      (flag) => !survivalFlagOverridesSchema.keyof().safeParse(flag).success,
    ),
    checkpoints: baseline.groups.map((group) => compareCheckpoint(group, baseline, variants)),
  };
}
