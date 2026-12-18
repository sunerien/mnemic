import { isDeepStrictEqual } from "node:util";
import { FeatureFlagSnapshotSchema } from "@mnemic/shared/flags";
import { z } from "zod";
import { buildMemoryBaselineBundle } from "./memory-baseline-bundle.js";
import { prepareMemoryBaselineReview } from "./memory-baseline-review.js";
import { buildMemoryBenchmark } from "./memory-benchmark.js";
import {
  comparisonMethods,
  prepareMemoryComparison,
  runUsageSchema,
} from "./memory-run-comparison.js";
import { assessPreparedScale } from "./memory-scale-acceptance.js";
import { benchmarkResolutionProfile, survivalCallBudgetSchema } from "./survival-pair-options.js";

const uuid = z.string().uuid();
const positive = z.number().int().positive().safe();
const result = z
  .object({
    questionId: z.string(),
    untilSessionId: z.string(),
    projectId: uuid,
    traceId: uuid,
    beliefVersionIds: z.array(uuid),
    sourceEvidenceIds: z.array(z.string()),
    replay: z
      .array(
        z
          .object({
            anchorVersionId: uuid,
            observationId: uuid,
            sourceEvidenceId: z.string(),
          })
          .strict(),
      )
      .max(benchmarkResolutionProfile.topK)
      .optional(),
    retrievalAbstained: z.boolean(),
    inputTokens: positive,
  })
  .strict();

const runSchema = z
  .object({
    suite: z.unknown(),
    modelCallBudget: survivalCallBudgetSchema.optional(),
    mnemic: z
      .object({
        schemaVersion: z.literal(1),
        datasetId: z.string(),
        method: z.literal("mnemic"),
        generationModel: z.string(),
        embeddingModel: z.string(),
        extractionModel: z.string().trim().min(1),
        seed: z.number().int().safe(),
        inputTokenBudget: positive,
        resolutionProfile: z.literal(benchmarkResolutionProfile.id).optional(),
        mnemicFlagsSnapshot: FeatureFlagSnapshotSchema.refine(
          ({ flags }) => !flags.reranker && !flags.decay,
        ),
        rows: z
          .array(
            z.discriminatedUnion("status", [
              result.extend({ status: z.literal("answered"), answer: z.string() }),
              result.extend({ status: z.literal("context-overflow") }),
            ]),
          )
          .max(100),
      })
      .strict(),
  })
  .strict();

export function prepareMemoryBenchmarkReview(input: unknown) {
  return reviewRun(runSchema.parse(input));
}

function reviewRun(run: z.infer<typeof runSchema>) {
  const { mnemic } = run;
  const flags = mnemic.mnemicFlagsSnapshot.flags;
  if (mnemic.resolutionProfile ? flags.read_time_reinforcement : flags.read_time_resolution)
    throw Error("INVALID_BENCHMARK_RESOLUTION_FLAGS");
  const suite = prepareMemoryBaselineReview(run.suite);
  const selected = new Set(suite.questionIds);
  const cases = buildMemoryBenchmark().projects.flatMap((project) =>
    project.questions
      .filter((question) => selected.has(question.id))
      .map((question) => ({ project, question })),
  );
  if (
    mnemic.datasetId !== suite.datasetId ||
    mnemic.generationModel !== suite.generationModel ||
    mnemic.embeddingModel !== suite.embeddingModel ||
    mnemic.seed !== suite.seed ||
    mnemic.inputTokenBudget !== suite.inputTokenBudget ||
    mnemic.rows.length !== cases.length
  )
    throw Error("INCOMPATIBLE_BENCHMARK_RUN");

  const projects = new Map<string, string>();
  const traces = new Set<string>();
  const sources = new Map<string, string>();
  const sourceByObservation = new Map<string, string>();
  const observationBySource = new Map<string, string>();
  const rows = mnemic.rows.map((row, index) => {
    const { project, question } = cases[index]!;
    const projectId = row.projectId.toLowerCase();
    const traceId = row.traceId.toLowerCase();
    const versions = row.beliefVersionIds.map((id) => id.toLowerCase());
    const answered = row.status === "answered";
    const fits = row.inputTokens <= mnemic.inputTokenBudget;
    if (
      row.questionId !== question.id ||
      suite.questionIds[index] !== question.id ||
      row.untilSessionId !== question.untilSessionId ||
      answered !== fits ||
      traces.has(traceId) ||
      (projects.has(project.id) && projects.get(project.id) !== projectId) ||
      new Set(versions).size !== versions.length ||
      (mnemic.resolutionProfile && versions.length > benchmarkResolutionProfile.topK) ||
      (row.replay !== undefined) !== flags.read_time_resolution ||
      versions.length !== row.sourceEvidenceIds.length ||
      row.retrievalAbstained !== (versions.length === 0)
    )
      throw Error("INVALID_BENCHMARK_ROW");
    projects.set(project.id, projectId);
    traces.add(traceId);

    // The same message can support multiple versions. Each version has one source.
    const cutoff = project.sessions.findIndex((session) => session.id === question.untilSessionId);
    const visible = project.sessions.slice(0, cutoff + 1).flatMap((session) => session.messages);
    const anchorMessages = row.sourceEvidenceIds.map((id, rank) => {
      const message = visible.find((entry) => entry.id === id);
      const version = versions[rank]!;
      if (!message || (sources.has(version) && sources.get(version) !== id)) {
        throw Error("INVALID_BENCHMARK_SOURCE");
      }
      sources.set(version, id);
      return message;
    });
    // Replay can drop an anchor or select a later observation. Never grade the
    // first version as delivered when the group was retracted.
    let rank = -1;
    const sourceMessages =
      row.replay?.map(({ anchorVersionId, observationId, sourceEvidenceId }) => {
        const anchor = anchorVersionId.toLowerCase();
        const position = versions.indexOf(anchor);
        const id = observationId.toLowerCase();
        // Ingest deduplicates by evidence within a normalized belief group.
        const source = anchor + ":" + sourceEvidenceId;
        const message = visible.find((entry) => entry.id === sourceEvidenceId);
        if (
          !message ||
          position <= rank ||
          visible.indexOf(message) < visible.indexOf(anchorMessages[position]!) ||
          (sourceByObservation.has(id) && sourceByObservation.get(id) !== source) ||
          (observationBySource.has(source) && observationBySource.get(source) !== id)
        )
          throw Error("INVALID_BENCHMARK_REPLAY_SOURCE");
        rank = position;
        sourceByObservation.set(id, source);
        observationBySource.set(source, id);
        return message;
      }) ?? anchorMessages;
    const { gold } = question;
    return {
      ...row,
      question,
      sourceMessages,
      referenceAnswer:
        gold.expected === "answer"
          ? project.facts.find((fact) => fact.id === gold.factId)!.value
          : null,
      annotation: answered
        ? {
            id: question.id,
            kind: question.kind,
            expected: gold.expected,
            staleFactIds: gold.staleFactIds,
            observed: null,
            recalledFactIds: null,
          }
        : null,
    };
  });
  if (new Set(projects.values()).size !== projects.size) throw Error("REUSED_BENCHMARK_PROJECT");
  return { ...run, suite, mnemic: { ...mnemic, rows, writes: null } };
}

const bundleInput = z
  .object({
    run: runSchema,
    review: z.unknown(),
    usage: z.unknown().optional(),
  })
  .strict();

// Read only edits here. The existing bundle validator checks the baseline
// draft, all metric labels, write IDs and measured usage.
const edits = z.object({
  suite: z.unknown(),
  mnemic: z.object({
    writes: z.array(z.unknown()).max(10_000),
    rows: z
      .array(
        z.object({
          annotation: z.object({
            observed: z.string(),
            recalledFactIds: z.array(z.string()).max(200),
          }),
        }),
      )
      .max(100),
  }),
});

export function buildMemoryBenchmarkBundle(input: unknown) {
  return validateSubmission(bundleInput.parse(input)).bundle;
}

export function benchmarkSettings({
  suite,
  mnemic,
  modelCallBudget,
}: ReturnType<typeof prepareMemoryBenchmarkReview>) {
  return {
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
  };
}

const reportInput = bundleInput.extend({
  usage: z.record(z.enum(comparisonMethods), runUsageSchema).optional(),
  pricingRevision: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .nullable()
    .optional(),
  sdkCoverage: z.enum(["complete", "incomplete"]).optional(),
});

function reportMetering({ run, usage, pricingRevision, sdkCoverage }: z.infer<typeof reportInput>) {
  // Standalone usage files can cover a subset of methods. The measured runner always
  // reports every method and clears both native totals when reconciliation fails.
  if (pricingRevision === undefined && sdkCoverage === undefined) return null;
  const native = usage?.mnemic;
  if (
    pricingRevision === undefined ||
    !sdkCoverage ||
    !run.modelCallBudget ||
    !native ||
    comparisonMethods.some((method) => !usage[method]) ||
    (sdkCoverage === "incomplete" && (native.totalTokens !== null || native.estimatedCost !== null))
  )
    throw Error("INCONSISTENT_BENCHMARK_METERING");
  return { pricingRevision, sdkCoverage };
}

export function validateMemoryBenchmarkSubmission(input: unknown) {
  const parsed = reportInput.parse(input);
  const metering = reportMetering(parsed);
  return { ...validateSubmission(parsed), metering };
}

export function buildMemoryBenchmarkReport(input: unknown) {
  const { draft, bundle, metering } = validateMemoryBenchmarkSubmission(input);
  const prepared = prepareMemoryComparison(bundle);
  return {
    schemaVersion: 1,
    settings: benchmarkSettings(draft),
    flagsSnapshot: draft.mnemic.mnemicFlagsSnapshot,
    callsUsed: draft.modelCallBudget?.used ?? null,
    metering,
    comparison: prepared.comparison,
    scale: assessPreparedScale(prepared),
  };
}

function validateSubmission({ run, review, usage }: z.infer<typeof bundleInput>) {
  const draft = reviewRun(run);
  const { suite, mnemic } = edits.parse(review);
  const questions = draft.mnemic.rows.map((row, index) => {
    const grade = mnemic.rows[index]?.annotation;
    if (!row.annotation || !grade || (!row.sourceMessages.length && grade.recalledFactIds.length)) {
      throw Error("INVALID_MNEMIC_GRADE");
    }
    return { ...row.annotation, ...grade };
  });
  const rows = draft.mnemic.rows.map((row, index) => ({ ...row, annotation: questions[index] }));
  const { writes } = mnemic;
  if (!isDeepStrictEqual(review, { ...draft, suite, mnemic: { ...draft.mnemic, rows, writes } })) {
    throw Error("BENCHMARK_REVIEW_MISMATCH");
  }
  const { datasetId, generationModel, seed, schemaVersion } = draft.mnemic;
  const bundle = buildMemoryBaselineBundle({
    suite: run.suite,
    review: suite,
    mnemic: { datasetId, generationModel, seed, annotations: { schemaVersion, writes, questions } },
    usage,
  });
  return { bundle, draft };
}
