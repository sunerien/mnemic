import { isDeepStrictEqual } from "node:util";
import { FeatureFlagsSchema, type FeatureFlags } from "@mnemic/shared/flags";
import { z } from "zod";
import { selectionExposure } from "./memory-run-comparison.js";
import { createMatchedBatchReader, summarizeUsage, survivalUsageDelta } from "./survival-batch.js";
import { benchmarkFlagOverridesSchema } from "./survival-pair-options.js";
import {
  summarizeSurvivalProbes,
  validateGradedSurvivalPair,
  survivalScoreUsage,
} from "./survival-pair-scoring.js";

const inputSchema = z.object({ control: z.unknown(), variant: z.unknown() }).strict();
const matchedFields = [
  "schemaVersion",
  "datasetId",
  "generationModel",
  "embeddingModel",
  "extractionModel",
  "seed",
  "inputTokenBudget",
  "topK",
  "resolutionProfile",
] as const;

type Profile = ReturnType<typeof validateGradedSurvivalPair>["pair"]["resolutionProfile"];
export function supportedSurvivalFlags(profile: Profile) {
  return FeatureFlagsSchema.keyof().options.filter((flag) => {
    if (flag === "read_time_resolution" || flag === "decay" || flag === "reranker")
      return !!profile;
    if (flag === "read_time_reinforcement") return !profile;
    return benchmarkFlagOverridesSchema.keyof().safeParse(flag).success;
  });
}

export function survivalAblationFlag(
  controlFlags: FeatureFlags,
  variantFlags: FeatureFlags,
  profile?: Profile,
) {
  const changed = FeatureFlagsSchema.keyof().options.filter(
    (key) => controlFlags[key] !== variantFlags[key],
  );
  const [flag] = changed;
  if (
    changed.length !== 1 ||
    !flag ||
    !supportedSurvivalFlags(profile).includes(flag) ||
    (flag === "read_time_reinforcement" && controlFlags.read_time_resolution)
  ) {
    throw Error("INVALID_SURVIVAL_ABLATION_FLAG");
  }

  return flag;
}

// Selection exposure applies only to reinforcement. Legacy drafts may omit sources.
export function survivalExposure(
  rows: ReturnType<typeof validateGradedSurvivalPair>["pair"]["rows"],
) {
  const sources = new Map<string, string>();
  const selections = [];
  for (const { mnemic } of rows) {
    const { beliefVersionIds, sourceEvidenceIds, retrievalAbstained } = mnemic;
    if (!beliefVersionIds || !sourceEvidenceIds) return null;
    if (retrievalAbstained !== undefined && retrievalAbstained !== (beliefVersionIds.length === 0))
      return null;
    // Pair validation already checks alignment, uniqueness and cutoff per probe.
    for (const [index, id] of beliefVersionIds.entries()) {
      const key = id.toLowerCase();
      const source = sourceEvidenceIds[index]!;
      if (sources.has(key) && sources.get(key) !== source) return null;
      sources.set(key, source);
    }
    selections.push({ beliefVersionIds });
  }
  return selectionExposure(selections);
}

export function compareExposure(
  control: ReturnType<typeof survivalExposure>,
  variant: ReturnType<typeof survivalExposure>,
) {
  if (!control || !variant) throw Error("INVALID_SURVIVAL_EXPOSURE");
  return { selectionExposure: { control, variant } };
}

// The caller chooses the common graded population across all arms in the report.
export function compareSurvivalProbes(
  includedIds: readonly string[],
  control: ReturnType<typeof summarizeSurvivalProbes>,
  variant: ReturnType<typeof summarizeSurvivalProbes>,
) {
  const gains: string[] = [];
  const losses: string[] = [];
  const probeChanges = [];
  for (const questionId of includedIds) {
    const before = control.get(questionId)!;
    const after = variant.get(questionId)!;
    if (before.outcome !== "correct" && after.outcome === "correct") gains.push(questionId);
    if (before.outcome === "correct" && after.outcome !== "correct") losses.push(questionId);
    if (before.outcome !== after.outcome || before.goldCoverage !== after.goldCoverage)
      probeChanges.push({ questionId, control: before, variant: after });
  }
  return { gains, losses, probeChanges };
}

export function compareSurvivalAblation(input: unknown) {
  const parsed = inputSchema.parse(input);
  const read = createMatchedBatchReader();
  const batches =
    Array.isArray(parsed.control) || Array.isArray(parsed.variant)
      ? { control: read(parsed.control), variant: read(parsed.variant) }
      : null;
  const control = batches?.control.validated ?? validateGradedSurvivalPair(parsed.control);
  const variant = batches?.variant.validated ?? validateGradedSurvivalPair(parsed.variant);
  const { pair, probes } = control;
  const controlFlags = batches?.control.metadata.mnemicFlags ?? pair.mnemicFlagsSnapshot?.flags;
  const variantFlags =
    batches?.variant.metadata.mnemicFlags ?? variant.pair.mnemicFlagsSnapshot?.flags;
  if (!controlFlags || !variantFlags) {
    throw Error("MISSING_SURVIVAL_FLAGS_SNAPSHOT");
  }

  if (
    matchedFields.some((field) => pair[field] !== variant.pair[field]) ||
    !isDeepStrictEqual(pair.tokenCounter, variant.pair.tokenCounter) ||
    (pair.rerankerProfile &&
      variant.pair.rerankerProfile &&
      !isDeepStrictEqual(pair.rerankerProfile, variant.pair.rerankerProfile)) ||
    pair.modelCallBudget?.limit !== variant.pair.modelCallBudget?.limit ||
    probes.length === 0 ||
    probes.length !== variant.probes.length ||
    probes.some(({ question }, index) => question.id !== variant.probes[index]?.question.id)
  ) {
    throw Error("MISMATCHED_SURVIVAL_ABLATION_RUNS");
  }

  const flag = survivalAblationFlag(controlFlags, variantFlags, pair.resolutionProfile);
  const decayProfile = pair.decayProfile ?? variant.pair.decayProfile;
  if (
    !batches &&
    (pair.resolutionProfile || flag === "read_time_reinforcement" || flag === "retrieval_time")
  ) {
    // A single draft can cover several projects. Enforce the same independent
    // project, trace and version identities as the batched and matrix paths.
    read([parsed.control]);
    read([parsed.variant]);
  }

  const controlProbes = summarizeSurvivalProbes(control);
  const variantProbes = summarizeSurvivalProbes(variant);
  const checkpoints = control.checkpoints.map((checkpoint) => {
    const questions = probes.filter(({ question }) => question.checkpoint === checkpoint);
    const includedIds: string[] = [];
    const excluded = [];
    let controlCorrect = 0;
    let variantCorrect = 0;
    for (const {
      question: { id },
    } of questions) {
      const before = controlProbes.get(id)!.outcome;
      const after = variantProbes.get(id)!.outcome;
      if (
        before === "ungraded" ||
        after === "ungraded" ||
        before === "context-overflow" ||
        after === "context-overflow"
      ) {
        excluded.push({ questionId: id, control: before, variant: after });
        continue;
      }
      includedIds.push(id);
      if (before === "correct") controlCorrect++;
      if (after === "correct") variantCorrect++;
    }
    const jointlyGradedQuestions = includedIds.length;
    const percentage = (count: number) =>
      jointlyGradedQuestions === 0 ? null : (100 * count) / jointlyGradedQuestions;
    return {
      checkpoint,
      selectedQuestions: questions.length,
      jointlyGradedQuestions,
      controlCorrect,
      variantCorrect,
      controlAccuracyPercent: percentage(controlCorrect),
      variantAccuracyPercent: percentage(variantCorrect),
      deltaPercentagePoints: percentage(variantCorrect - controlCorrect),
      ...compareSurvivalProbes(includedIds, controlProbes, variantProbes),
      excluded,
    };
  });

  return {
    schemaVersion: 1,
    datasetId: pair.datasetId,
    generationModel: pair.generationModel,
    embeddingModel: pair.embeddingModel,
    extractionModel: pair.extractionModel,
    seed: pair.seed,
    inputTokenBudget: pair.inputTokenBudget,
    ...(pair.tokenCounter && { tokenCounter: pair.tokenCounter }),
    topK: pair.topK,
    ...(pair.resolutionProfile ? { resolutionProfile: pair.resolutionProfile } : {}),
    ...(decayProfile ? { decayProfile } : {}),
    ...(batches
      ? { control: batches.control.metadata, variant: batches.variant.metadata }
      : {
          modelCallLimit: pair.modelCallBudget?.limit ?? null,
          ...(pair.rerankerProfile ? { controlReranking: survivalScoreUsage(pair) } : {}),
          ...(variant.pair.rerankerProfile
            ? { variantReranking: survivalScoreUsage(variant.pair) }
            : {}),
          controlFlagsSnapshot: pair.mnemicFlagsSnapshot,
          variantFlagsSnapshot: variant.pair.mnemicFlagsSnapshot,
          ...(pair.metering ? { controlMetering: pair.metering } : {}),
          ...(variant.pair.metering ? { variantMetering: variant.pair.metering } : {}),
        }),
    ...survivalUsageDelta(
      batches ? batches.control.metering : summarizeUsage([pair.metering]),
      batches ? batches.variant.metering : summarizeUsage([variant.pair.metering]),
    ),
    flag,
    ...(flag === "read_time_reinforcement"
      ? compareExposure(survivalExposure(pair.rows), survivalExposure(variant.pair.rows))
      : {}),
    checkpoints,
  };
}
