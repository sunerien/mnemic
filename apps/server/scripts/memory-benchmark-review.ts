import { isDeepStrictEqual } from "node:util";
import { FeatureFlagSnapshotSchema } from "@mnemic/shared/flags";
import { z } from "zod";
import { reviewedBaselinePrompt } from "./context-baselines.js";
import type { loadEvaluationCounter } from "./evaluation-counter.js";
import { tokenCounterSchema } from "./benchmark-token-counter.js";
import { createReplayValidator, replaySourcesSchema } from "./benchmark-replay-sources.js";
import { prepareMemoryBaselineBundle } from "./memory-baseline-bundle.js";
import { inspectMemoryBaselineReview } from "./memory-baseline-review.js";
import { buildMemoryBenchmark } from "./memory-benchmark.js";
import {
  comparisonMethods,
  matchesUsageBreakdown,
  prepareMemoryComparison,
  runUsageSchema,
  usageBreakdownSchema,
} from "./memory-run-comparison.js";
import { assessPreparedScale } from "./memory-scale-acceptance.js";
import {
  benchmarkDecayProfile,
  benchmarkRerankerProfileSchema,
  benchmarkResolutionProfile,
  survivalCallBudgetSchema,
} from "./survival-pair-options.js";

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
    replay: replaySourcesSchema.optional(),
    retrievalAbstained: z.boolean(),
    inputTokens: positive,
  })
  .strict();

const runSchema = z
  .object({
    suite: z.unknown(),
    modelCallBudget: survivalCallBudgetSchema.optional(),
    tokenCounter: tokenCounterSchema.optional(),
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
        decayProfile: z.literal(benchmarkDecayProfile.id).optional(),
        rerankerProfile: benchmarkRerankerProfileSchema.optional(),
        mnemicFlagsSnapshot: FeatureFlagSnapshotSchema,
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
  return reviewRun(runSchema.parse(input)).draft;
}

export function benchmarkScoreUsage({
  rerankerProfile,
  rows,
}: z.infer<typeof runSchema>["mnemic"]) {
  return rerankerProfile
    ? { rerankerProfile, rerankCalls: rows.filter((row) => !row.retrievalAbstained).length }
    : {};
}

function reviewRun(run: z.infer<typeof runSchema>) {
  const { mnemic } = run;
  const flags = mnemic.mnemicFlagsSnapshot.flags;
  if (
    flags.reranker !== !!mnemic.rerankerProfile ||
    (flags.reranker && (!mnemic.resolutionProfile || !run.modelCallBudget))
  )
    throw Error("INVALID_BENCHMARK_RERANKER");
  if (
    flags.decay !== (mnemic.decayProfile !== undefined) ||
    (flags.decay && !mnemic.resolutionProfile)
  )
    throw Error("INVALID_BENCHMARK_DECAY_PROFILE");
  if (mnemic.resolutionProfile ? flags.read_time_reinforcement : flags.read_time_resolution)
    throw Error("INVALID_BENCHMARK_RESOLUTION_FLAGS");
  const { review: suite, calls } = inspectMemoryBaselineReview(run.suite);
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
  const validateReplay = createReplayValidator();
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

    const cutoff = project.sessions.findIndex((session) => session.id === question.untilSessionId);
    const visible = project.sessions.slice(0, cutoff + 1).flatMap((session) => session.messages);
    const delivered = validateReplay(row.replay, versions, row.sourceEvidenceIds, (id) =>
      visible.findIndex((entry) => entry.id === id),
    );
    const sourceMessages = delivered.map((id) => visible.find((entry) => entry.id === id)!);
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
  if (mnemic.rerankerProfile && run.modelCallBudget) {
    const answers = rows.filter((row) => row.status === "answered").length;
    const scores = rows.filter((row) => !row.retrievalAbstained).length;
    if (run.modelCallBudget.used < calls.baseline + answers + calls.messageCount + scores)
      throw Error("INCONSISTENT_BENCHMARK_METERING");
  }
  return { draft: { ...run, suite, mnemic: { ...mnemic, rows, writes: null } }, calls };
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
  tokenCounter,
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
    ...(tokenCounter && { tokenCounter }),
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
  mnemicUsageBreakdown: usageBreakdownSchema.optional(),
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

function checkUsageBreakdown(
  { mnemicUsageBreakdown, usage, pricingRevision, sdkCoverage }: z.infer<typeof reportInput>,
  { draft, calls }: ReturnType<typeof reviewRun>,
) {
  if (!mnemicUsageBreakdown) return;
  const { answers, memory } = mnemicUsageBreakdown;
  if (
    !sdkCoverage ||
    !draft.modelCallBudget ||
    answers.calls !== draft.mnemic.rows.filter((row) => row.status === "answered").length ||
    !usage?.mnemic ||
    pricingRevision === undefined ||
    !matchesUsageBreakdown(mnemicUsageBreakdown, usage.mnemic, sdkCoverage, pricingRevision)
  )
    throw Error("INCONSISTENT_BENCHMARK_METERING");

  // Each replayed message requires at least one extraction. Retries and
  // embeddings share the remaining SDK budget, even with partial telemetry.
  const sdkCalls = draft.modelCallBudget.used - calls.baseline - answers.calls;
  if (sdkCalls < calls.messageCount || (memory && memory.calls !== sdkCalls))
    throw Error("INCONSISTENT_BENCHMARK_METERING");
}

export function validateMemoryBenchmarkSubmission(input: unknown) {
  const parsed = reportInput.parse(input);
  const metering = reportMetering(parsed);
  const validated = validateSubmission(parsed);
  checkUsageBreakdown(parsed, validated);
  const { draft, bundle, pairs, temporalPairs } = validated;
  return {
    draft,
    bundle,
    pairs,
    temporalPairs,
    metering,
    mnemicUsageBreakdown: parsed.mnemicUsageBreakdown,
  };
}

export function replayRegistry() {
  return { projects: new Set<string>(), traces: new Set<string>() };
}

type Replay = ReturnType<typeof validateMemoryBenchmarkSubmission>["draft"]["mnemic"];

export function registerBenchmarkReplay(seen: ReturnType<typeof replayRegistry>, mnemic: Replay) {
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
}

export function verifyBenchmarkContext(
  { suite, tokenCounter }: ReturnType<typeof prepareMemoryBenchmarkReview>,
  counter: ReturnType<typeof loadEvaluationCounter>,
) {
  if (!isDeepStrictEqual(tokenCounter, counter.tokenCounter))
    throw Error("INVALID_BENCHMARK_COUNTER");
  for (const row of suite.rows) {
    if (counter.countInputTokens(reviewedBaselinePrompt(row)) !== row.inputTokens)
      throw Error("INVALID_BASELINE_INPUT_TOKENS");
  }
}

export function buildMemoryBenchmarkReport(input: unknown) {
  return reportFromSubmission(validateMemoryBenchmarkSubmission(input));
}

export function reportFromSubmission({
  draft,
  bundle,
  metering,
  mnemicUsageBreakdown,
}: ReturnType<typeof validateMemoryBenchmarkSubmission>) {
  const prepared = prepareMemoryComparison(bundle);
  return {
    schemaVersion: 1,
    settings: benchmarkSettings(draft),
    flagsSnapshot: draft.mnemic.mnemicFlagsSnapshot,
    ...benchmarkScoreUsage(draft.mnemic),
    ...(draft.mnemic.decayProfile ? { decayProfile: draft.mnemic.decayProfile } : {}),
    callsUsed: draft.modelCallBudget?.used ?? null,
    metering,
    ...(mnemicUsageBreakdown && { mnemicUsageBreakdown }),
    comparison: prepared.comparison,
    scale: assessPreparedScale(prepared, mnemicUsageBreakdown),
  };
}

function validateSubmission({ run, review, usage }: z.infer<typeof bundleInput>) {
  const { draft, calls } = reviewRun(run);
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
  const { bundle, pairs, temporalPairs } = prepareMemoryBaselineBundle({
    suite: run.suite,
    review: suite,
    mnemic: { datasetId, generationModel, seed, annotations: { schemaVersion, writes, questions } },
    usage,
  });
  return { bundle, draft, pairs, temporalPairs, calls };
}
