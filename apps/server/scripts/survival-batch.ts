import { isDeepStrictEqual } from "node:util";
import type { z } from "zod";
import {
  boundedUsage,
  createUsageAccumulator,
  usageTotalsDifference,
} from "./memory-run-comparison.js";
import { buildMemorySurvivalDataset } from "./memory-survival-dataset.js";
import { scoreSurvivalPair, survivalSubmissionSchema } from "./survival-pair-scoring.js";

// A synthetic project has one replay history, even across checkpoints. Check both
// directions so disjoint question IDs cannot hide a split or a shared DB project.
function replayScope() {
  const physicalProjects = new Set<string>();
  const traces = new Set<string>();
  const versions = new Map<string, string>();
  return (rows: ReturnType<typeof survivalSubmissionSchema.parse>["pair"]["rows"]) => {
    const physical = rows[0]?.mnemic.projectId?.toLowerCase();
    if (!physical || physicalProjects.has(physical)) throw Error("INVALID_SURVIVAL_BATCH_PROJECT");
    physicalProjects.add(physical);
    for (const { mnemic } of rows) {
      const trace = mnemic.traceId?.toLowerCase();
      if (mnemic.projectId?.toLowerCase() !== physical || !trace || traces.has(trace))
        throw Error("INVALID_SURVIVAL_BATCH_REPLAY");
      traces.add(trace);
      for (const id of mnemic.beliefVersionIds ?? []) {
        const version = id.toLowerCase();
        if (versions.has(version) && versions.get(version) !== physical)
          throw Error("INVALID_SURVIVAL_BATCH_VERSION");
        versions.set(version, physical);
      }
    }
  };
}

type Metering = z.infer<typeof survivalSubmissionSchema>["pair"]["metering"];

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
    },
  };
}

type ArmUsage = ReturnType<typeof summarizeUsage>;

export function survivalUsageDelta(control: ArmUsage, variant: ArmUsage) {
  if (!control || !variant) return {};
  return {
    usageDelta: usageTotalsDifference(
      control.usage.mnemic,
      variant.usage.mnemic,
      control.pricingRevision !== null && control.pricingRevision === variant.pricingRevision,
    ),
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
        flags: mnemicFlagsSnapshot.flags,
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

  const { settings, flags } = parts[0]!;
  if (
    parts.some(
      (part) =>
        !isDeepStrictEqual(part.settings, settings) || !isDeepStrictEqual(part.flags, flags),
    )
  )
    throw Error("MISMATCHED_SURVIVAL_BATCH_SETTINGS");
  const batches = parts.map(({ summary }) => summary);
  const metering = summarizeUsage(batches.map((batch) => batch.metering));
  const totalModelCalls = batches.every(({ modelCallBudget }) => modelCallBudget)
    ? batches.reduce((sum, batch) => sum + BigInt(batch.modelCallBudget!.used), 0n).toString()
    : null;
  return {
    settings,
    metering,
    submission: {
      pair: { ...settings, rows: parts.flatMap(({ rows }) => rows) },
      grades: parts.flatMap(({ grades }) => grades),
    },
    metadata: {
      mnemicFlags: flags,
      batches,
      totalModelCalls,
      ...(metering ? { usageTotals: metering.usage } : {}),
    },
  };
}

export function scoreSurvivalBatch(input: unknown) {
  const { submission, metadata } = prepareSurvivalBatch(input);
  return { ...scoreSurvivalPair(submission), ...metadata };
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
