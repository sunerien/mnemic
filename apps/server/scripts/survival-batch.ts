import { isDeepStrictEqual } from "node:util";
import type { z } from "zod";
import {
  boundedUsage,
  createUsageAccumulator,
  usageTotalsDifference,
} from "./memory-run-comparison.js";
import { buildMemorySurvivalDataset } from "./memory-survival-dataset.js";
import {
  type SurvivalContextCheck,
  checkSurvivalUsage,
  replayScope,
  scoreValidatedSurvivalPair,
  validateParsedSurvivalPair,
  survivalScoreUsage,
  survivalSubmissionSchema,
} from "./survival-pair-scoring.js";

type Metering = z.infer<typeof survivalSubmissionSchema>["pair"]["metering"];

function sumStages(receipts: Metering[], samePrices: boolean) {
  const stages = receipts.map((receipt) => receipt?.mnemicUsageBreakdown);
  if (stages.some((stage) => !stage)) return {};

  function sum(key: "answers" | "memory") {
    const usage = createUsageAccumulator();
    let calls = 0n;
    for (const stage of stages) {
      const row = stage?.[key];
      if (!row) return null;
      // Overflow can skip all answers in a batch. Only actual calls need receipts.
      if (!row.calls) continue;
      calls += BigInt(row.calls);
      usage.add(boundedUsage(row, samePrices));
    }
    return { calls: calls.toString(), ...usage.summary() };
  }
  return { mnemicUsageBreakdown: { answers: sum("answers"), memory: sum("memory") } };
}

export function summarizeUsage(receipts: Metering[]) {
  const measured = receipts.filter((receipt) => receipt !== undefined);
  if (!measured.length) return undefined;
  const revision = measured[0]!.pricingRevision;
  const samePrices = revision !== null && measured.every((r) => r.pricingRevision === revision);

  function sum(method: "mnemic" | "vector-memory") {
    if (measured.length !== receipts.length) return { totalTokens: null, estimatedCost: null };
    // SDK pricing only applies to Mnemic. Vector prices come from adapter receipts.
    const priced = method === "vector-memory" || samePrices;
    const total = createUsageAccumulator();
    for (const receipt of measured) total.add(boundedUsage(receipt.usage[method], priced));
    return total.summary();
  }
  return {
    pricingRevision: samePrices ? revision : null,
    usage: {
      measuredBatches: measured.length,
      sdkCompleteBatches: measured.filter((r) => r.sdkCoverage === "complete").length,
      mnemic: sum("mnemic"),
      "vector-memory": sum("vector-memory"),
      ...sumStages(receipts, samePrices),
    },
  };
}

type ArmUsage = ReturnType<typeof summarizeUsage>;

export function survivalUsageDelta(control: ArmUsage, variant: ArmUsage) {
  if (!control || !variant) return {};
  const samePrices =
    control.pricingRevision !== null && control.pricingRevision === variant.pricingRevision;
  const usageDelta = usageTotalsDifference(control.usage.mnemic, variant.usage.mnemic, samePrices);
  const before = control.usage.mnemicUsageBreakdown;
  const after = variant.usage.mnemicUsageBreakdown;
  if (!before || !after) return { usageDelta };

  type Stage = typeof before.answers;
  function difference(a: Stage, b: Stage) {
    if (!a || !b) return null;
    return {
      calls: (BigInt(b.calls) - BigInt(a.calls)).toString(),
      ...usageTotalsDifference(a, b, samePrices),
    };
  }
  return {
    usageDelta,
    usageDeltaByStage: {
      answers: difference(before.answers, after.answers),
      memory: difference(before.memory, after.memory),
    },
  };
}

function prepareSurvivalBatch(input: unknown, checkProject = replayScope()) {
  const { projects } = buildMemorySurvivalDataset();
  if (!Array.isArray(input) || !input.length || input.length > projects.length)
    throw Error("INVALID_SURVIVAL_BATCH_SIZE");
  const selectedProjects = new Set<string>();
  const parts = input
    .map((value: unknown) => {
      const { pair, grades } = survivalSubmissionSchema.parse(value);
      checkSurvivalUsage(pair, projects);
      const { rows, mnemicFlagsSnapshot, modelCallBudget, metering, ...settings } = pair;
      if (!mnemicFlagsSnapshot) throw Error("MISSING_SURVIVAL_FLAGS_SNAPSHOT");
      const selected = new Map(rows.map((row) => [row.questionId, row]));
      if (grades.some(({ questionId }) => !selected.has(questionId)))
        throw Error("MISPLACED_SURVIVAL_BATCH_GRADE");
      const projectIds: string[] = [];
      const questionIds: string[] = [];
      for (const project of projects) {
        const probes = project.questions.flatMap(({ id }) => selected.get(id) ?? []);
        if (!probes.length) continue;
        if (selectedProjects.has(project.id)) throw Error("INVALID_SURVIVAL_BATCH_PROJECT");
        selectedProjects.add(project.id);
        checkProject(probes);
        projectIds.push(project.id);
        questionIds.push(...probes.map(({ questionId }) => questionId));
      }
      if (!rows.length || questionIds.length !== rows.length)
        throw Error("INVALID_SURVIVAL_BATCH_PROBES");
      return {
        settings,
        mnemicFlagsSnapshot,
        rows,
        grades,
        order: projects.findIndex(({ id }) => id === projectIds[0]),
        summary: {
          projectIds,
          questionIds,
          flagRevision: mnemicFlagsSnapshot.revision,
          modelCallBudget: modelCallBudget ?? null,
          ...(metering ? { metering } : {}),
        },
      };
    })
    .sort((a, b) => a.order - b.order);

  const { settings, mnemicFlagsSnapshot } = parts[0]!;
  const { flags } = mnemicFlagsSnapshot;
  if (
    parts.some(
      (part) =>
        !isDeepStrictEqual(part.settings, settings) ||
        !isDeepStrictEqual(part.mnemicFlagsSnapshot.flags, flags),
    )
  )
    throw Error("MISMATCHED_SURVIVAL_BATCH_SETTINGS");
  const batches = parts.map(({ summary }) => summary);
  const metering = summarizeUsage(batches.map((batch) => batch.metering));
  const totalModelCalls = batches.every(({ modelCallBudget }) => modelCallBudget)
    ? batches.reduce((sum, batch) => sum + BigInt(batch.modelCallBudget!.used), 0n).toString()
    : null;
  const validated = validateParsedSurvivalPair({
    pair: { ...settings, mnemicFlagsSnapshot, rows: parts.flatMap(({ rows }) => rows) },
    grades: parts.flatMap(({ grades }) => grades),
  });
  return {
    settings,
    metering,
    validated,
    metadata: {
      ...survivalScoreUsage(validated.pair),
      mnemicFlags: flags,
      batches,
      totalModelCalls,
      ...(metering ? { usageTotals: metering.usage } : {}),
    },
  };
}

export function scoreSurvivalBatch(input: unknown, checkContext?: SurvivalContextCheck) {
  const { validated, metadata } = prepareSurvivalBatch(input);
  checkContext?.(validated);
  // Only flag values are shared. Revisions belong to the individual batches.
  const { mnemicFlagsSnapshot: _snapshot, ...score } = scoreValidatedSurvivalPair(validated);
  return { ...score, ...metadata };
}

// Each arm sees the same synthetic projects but must have independent DB IDs.
export function createMatchedBatchReader() {
  const checkProject = replayScope();
  const layout = ({ metadata }: ReturnType<typeof prepareSurvivalBatch>) =>
    metadata.batches.map(({ questionIds, modelCallBudget }) => ({
      questionIds,
      limit: modelCallBudget?.limit,
    }));
  let expected: ReturnType<typeof layout> | undefined;
  return (input: unknown) => {
    const batch = prepareSurvivalBatch(input, checkProject);
    const current = layout(batch);
    expected ??= current;
    if (!isDeepStrictEqual(expected, current)) throw Error("MISMATCHED_SURVIVAL_ABLATION_BATCHES");
    return batch;
  };
}
