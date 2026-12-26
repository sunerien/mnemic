import { z } from "zod";
import { FeatureFlagSnapshotSchema } from "@mnemic/shared/flags";
import { tokenCounterSchema } from "./benchmark-token-counter.js";
import { createReplayValidator, replaySourcesSchema } from "./benchmark-replay-sources.js";
import {
  matchesUsageBreakdown,
  runUsageSchema,
  usageBreakdownSchema,
} from "./memory-run-comparison.js";
import { buildMemorySurvivalDataset } from "./memory-survival-dataset.js";
import { scoreMemorySurvival } from "./memory-survival-scoring.js";
import {
  benchmarkResolutionProfile,
  survivalCallBudgetSchema,
  benchmarkDecayProfile,
  benchmarkRerankerProfileSchema,
} from "./survival-pair-options.js";

const methods = ["mnemic", "vector-memory"] as const;
const grade = z.enum(["correct", "incorrect", "abstain"]);
const positiveInteger = z.number().int().positive().safe();
const label = z.string().trim().min(1);

// Project only the fields used for scoring and evidence review.
const result = z.object({
  questionId: z.string(),
  status: z.enum(["answered", "context-overflow"]),
  inputTokens: positiveInteger,
  answer: z.string().optional(),
});

const meteringSchema = z
  .object({
    pricingRevision: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .nullable(),
    sdkCoverage: z.enum(["complete", "incomplete"]),
    usage: z.object({ mnemic: runUsageSchema, "vector-memory": runUsageSchema }).strict(),
    mnemicUsageBreakdown: usageBreakdownSchema.optional(),
  })
  .strict()
  .refine(
    ({ sdkCoverage, usage: { mnemic } }) =>
      sdkCoverage === "complete" || (mnemic.totalTokens === null && mnemic.estimatedCost === null),
  );

const pairSchema = z
  .object({
    schemaVersion: z.literal(1),
    datasetId: label,
    generationModel: label,
    embeddingModel: label,
    extractionModel: label,
    seed: z.number().int().safe(),
    topK: positiveInteger,
    inputTokenBudget: positiveInteger,
    resolutionProfile: z.literal(benchmarkResolutionProfile.id).optional(),
    decayProfile: z.literal(benchmarkDecayProfile.id).optional(),
    rerankerProfile: benchmarkRerankerProfileSchema.optional(),
    modelCallBudget: survivalCallBudgetSchema.optional(),
    tokenCounter: tokenCounterSchema.optional(),
    metering: meteringSchema.optional(),
    mnemicFlagsSnapshot: FeatureFlagSnapshotSchema.optional(),
    rows: z
      .array(
        z.object({
          questionId: z.string(),
          mnemic: result.extend({
            untilSessionId: z.string(),
            projectId: z.string().uuid().optional(),
            traceId: z.string().uuid().optional(),
            beliefVersionIds: z.array(z.string().uuid()).optional(),
            sourceEvidenceIds: z.array(z.string()).optional(),
            replay: replaySourcesSchema.optional(),
            retrievalAbstained: z.boolean().optional(),
          }),
          vectorMemory: result.extend({
            baseline: z.literal("vector-memory"),
            sessionIds: z.array(z.string()).max(500).optional(),
          }),
        }),
      )
      .max(180),
  })
  .strict()
  .refine(
    ({ metering, rerankerProfile, modelCallBudget }) =>
      (!metering && !rerankerProfile) || !!modelCallBudget,
  );

export const survivalSubmissionSchema = z
  .object({
    pair: pairSchema,
    grades: z
      .array(
        z
          .object({
            questionId: z.string(),
            method: z.enum(methods),
            outcome: grade.nullable(),
          })
          .strict(),
      )
      .max(360),
  })
  .strict();

// A synthetic project has one replay history, even across checkpoints. Check both
// directions so disjoint question IDs cannot hide a split or a shared DB project.
export function replayScope() {
  const physicalProjects = new Set<string>();
  const traces = new Set<string>();
  const versions = new Map<string, string>();
  const observations = new Map<string, string>();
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
      for (const entry of mnemic.replay ?? []) {
        const id = entry.observationId.toLowerCase();
        if (observations.has(id) && observations.get(id) !== physical)
          throw Error("INVALID_SURVIVAL_BATCH_OBSERVATION");
        observations.set(id, physical);
      }
    }
  };
}

const resultKey = { mnemic: "mnemic", "vector-memory": "vectorMemory" } as const;
type Outcome = z.infer<typeof grade> | "context-overflow";
type SessionIndex = ReadonlyMap<string, { index: number; evidenceIds: string[] }>;

function selectedEvidence(
  sessionIds: string[],
  sessions: SessionIndex,
  cutoff: number,
  topK: number,
) {
  if (sessionIds.length > topK) throw Error("INVALID_SURVIVAL_VECTOR_SOURCES");
  let previous = -1;
  const evidenceIds = new Set<string>();
  for (const id of sessionIds) {
    const session = sessions.get(id);
    if (!session || session.index > cutoff || session.index <= previous) {
      throw Error("INVALID_SURVIVAL_VECTOR_SOURCES");
    }
    previous = session.index;
    for (const evidenceId of session.evidenceIds) evidenceIds.add(evidenceId);
  }
  return evidenceIds;
}

type SurvivalPair = z.infer<typeof pairSchema>;

export function survivalScoreUsage({
  rerankerProfile,
  rows,
}: Pick<SurvivalPair, "rerankerProfile" | "rows">) {
  return rerankerProfile
    ? {
        rerankerProfile,
        rerankCalls: rows.filter((row) => row.mnemic.retrievalAbstained === false).length,
      }
    : undefined;
}

// Check each original receipt before batch assembly drops the per-run budget.
export function checkSurvivalUsage(
  pair: SurvivalPair,
  projects: ReturnType<typeof buildMemorySurvivalDataset>["projects"],
) {
  const { metering, modelCallBudget, rows } = pair;
  if (!metering?.mnemicUsageBreakdown && !pair.rerankerProfile) return;
  const selected = new Set(rows.map((row) => row.questionId));
  // The vector baseline embeds each visible session once, even across repeated probes.
  const sessions = projects.reduce(
    (count, project) =>
      count +
      Math.max(0, ...project.questions.filter((q) => selected.has(q.id)).map((q) => q.checkpoint)),
    0,
  );
  const vectorCalls =
    sessions + rows.length + rows.filter((row) => row.vectorMemory.status === "answered").length;
  const answerCalls = rows.filter((row) => row.mnemic.status === "answered").length;
  if (!modelCallBudget) throw Error("INCONSISTENT_SURVIVAL_METERING");
  const sdkCalls = modelCallBudget.used - vectorCalls - answerCalls;
  // Each visible session requires one extraction. Score runs before prompt budgeting.
  if (sdkCalls < sessions + (survivalScoreUsage(pair)?.rerankCalls ?? 0))
    throw Error("INCONSISTENT_SURVIVAL_METERING");
  if (!metering?.mnemicUsageBreakdown) return;
  const { mnemicUsageBreakdown, usage, sdkCoverage, pricingRevision } = metering;
  const { answers, memory } = mnemicUsageBreakdown;
  if (
    answers.calls !== answerCalls ||
    (memory && memory.calls !== sdkCalls) ||
    !matchesUsageBreakdown(mnemicUsageBreakdown, usage.mnemic, sdkCoverage, pricingRevision)
  )
    throw Error("INCONSISTENT_SURVIVAL_METERING");
}

function validatePair(pair: z.infer<typeof pairSchema>) {
  const dataset = buildMemorySurvivalDataset();
  if (pair.datasetId !== dataset.datasetId) throw Error("UNKNOWN_SURVIVAL_DATASET");
  // Combined drafts have already had each individual receipt checked.
  if (pair.modelCallBudget) checkSurvivalUsage(pair, dataset.projects);

  const flags = pair.mnemicFlagsSnapshot?.flags;
  if (
    (flags?.decay === true) !== (pair.decayProfile !== undefined) ||
    (flags?.reranker === true) !== (pair.rerankerProfile !== undefined) ||
    (pair.resolutionProfile
      ? !flags || flags.read_time_reinforcement
      : flags?.read_time_resolution || flags?.decay || flags?.reranker)
  )
    throw Error("INVALID_SURVIVAL_ABLATION_FLAG");

  const questions = new Map(
    dataset.projects.flatMap((project) => {
      const sessions = new Map(
        project.sessions.map(({ id, messages }, index) => [
          id,
          { index, evidenceIds: messages.map((message) => message.id) },
        ]),
      );
      const evidenceIndex = new Map(
        project.sessions.flatMap(({ messages }, index) =>
          messages.map(({ id }) => [id, index] as const),
        ),
      );
      return project.questions.map(
        (question) => [question.id, { question, sessions, evidenceIndex }] as const,
      );
    }),
  );
  const rows = new Map<string, (typeof pair.rows)[number]>();
  for (const row of pair.rows) {
    const probe = questions.get(row.questionId);
    if (probe?.question.untilSessionId !== row.mnemic.untilSessionId || rows.has(row.questionId)) {
      throw Error("INVALID_SURVIVAL_PAIR_QUESTION");
    }
    for (const { questionId, status, inputTokens, answer } of [row.mnemic, row.vectorMemory]) {
      const answered = status === "answered";
      if (
        row.questionId !== questionId ||
        answered !== inputTokens <= pair.inputTokenBudget ||
        answered !== (answer !== undefined)
      ) {
        throw Error("INVALID_SURVIVAL_PAIR_RESULT");
      }
    }
    rows.set(row.questionId, row);
  }

  if (pair.resolutionProfile) {
    const checkProject = replayScope();
    for (const project of dataset.projects) {
      const matched = project.questions.flatMap(({ id }) => rows.get(id) ?? []);
      if (matched.length) checkProject(matched);
    }
  }
  const validateReplay = createReplayValidator();
  const probes = Array.from(questions.values()).flatMap(({ question, sessions, evidenceIndex }) => {
    const row = rows.get(question.id);
    if (!row) return [];
    const cutoff = sessions.get(question.untilSessionId)!.index;
    const { beliefVersionIds, sourceEvidenceIds } = row.mnemic;
    if (
      sourceEvidenceIds &&
      (beliefVersionIds?.length !== sourceEvidenceIds.length ||
        new Set(beliefVersionIds.map((id) => id.toLowerCase())).size !== beliefVersionIds.length ||
        sourceEvidenceIds.some((id) => (evidenceIndex.get(id) ?? Infinity) > cutoff))
    ) {
      throw Error("INVALID_SURVIVAL_MNEMIC_SOURCES");
    }
    let delivered = sourceEvidenceIds;
    const { replay, retrievalAbstained } = row.mnemic;
    if ((replay !== undefined) !== (flags?.read_time_resolution === true))
      throw Error("INVALID_SURVIVAL_REPLAY");
    if (pair.resolutionProfile) {
      if (
        !beliefVersionIds ||
        !sourceEvidenceIds ||
        beliefVersionIds.length > benchmarkResolutionProfile.topK ||
        retrievalAbstained !== (beliefVersionIds.length === 0)
      )
        throw Error("INVALID_SURVIVAL_MNEMIC_SOURCES");
      const versions = beliefVersionIds.map((id) => id.toLowerCase());
      delivered = validateReplay(replay, versions, sourceEvidenceIds, (id) => {
        const index = evidenceIndex.get(id);
        return index !== undefined && index <= cutoff ? index : -1;
      });
    }
    const sessionIds = row.vectorMemory.sessionIds;
    const selected = sessionIds ? selectedEvidence(sessionIds, sessions, cutoff, pair.topK) : null;
    return [{ row, question, selected, delivered }];
  });
  return { probes, checkpoints: dataset.checkpoints };
}

function goldCoverage(gold: string[], selected: ReadonlySet<string> | null) {
  return {
    selectedGoldEvidenceIds: selected ? gold.filter((id) => selected.has(id)) : null,
    missingGoldEvidenceIds: selected ? gold.filter((id) => !selected.has(id)) : null,
  };
}

export function prepareSurvivalReview(input: unknown) {
  const pair = pairSchema.parse(input);
  const { probes } = validatePair(pair);
  return {
    pair: {
      ...pair,
      rows: probes.map(({ row, question }) => ({
        ...row,
        review: {
          question: question.text,
          referenceAnswer: question.gold.answer,
          goldEvidenceIds: question.gold.evidenceIds,
        },
      })),
    },
    grades: probes.flatMap(({ row }) =>
      methods
        .filter((method) => row[resultKey[method]].status === "answered")
        .map((method) => ({ questionId: row.questionId, method, outcome: null })),
    ),
  };
}

export function validateGradedSurvivalPair(input: unknown) {
  return validateParsedSurvivalPair(survivalSubmissionSchema.parse(input));
}

// Batch assembly combines parsed rows without synthesizing a shared call limit.
export function validateParsedSurvivalPair({
  pair,
  grades,
}: z.infer<typeof survivalSubmissionSchema>) {
  const { probes, checkpoints } = validatePair(pair);
  const rows = new Map(probes.map(({ row }) => [row.questionId, row] as const));

  function collectOutcomes(method: (typeof methods)[number]) {
    const outcomes = new Map<string, Outcome>();
    const key = resultKey[method];
    for (const row of rows.values()) {
      if (row[key].status === "context-overflow") outcomes.set(row.questionId, "context-overflow");
    }
    const seen = new Set<string>();
    for (const entry of grades) {
      if (entry.method !== method) continue;
      if (rows.get(entry.questionId)?.[key].status !== "answered" || seen.has(entry.questionId)) {
        throw Error("INVALID_SURVIVAL_GRADE");
      }
      seen.add(entry.questionId);
      if (entry.outcome !== null) outcomes.set(entry.questionId, entry.outcome);
    }
    return outcomes;
  }
  const outcomes = {
    mnemic: collectOutcomes("mnemic"),
    "vector-memory": collectOutcomes("vector-memory"),
  };
  return { pair, probes, checkpoints, outcomes };
}

function reviewProbes({ probes, outcomes }: ReturnType<typeof validateGradedSurvivalPair>) {
  return probes.map(({ row, question, selected, delivered }) => {
    const sessionIds = row.vectorMemory.sessionIds;
    const mnemicOutcome = outcomes.mnemic.get(question.id) ?? "ungraded";
    const vectorOutcome = outcomes["vector-memory"].get(question.id) ?? "ungraded";
    const goldEvidenceIds = question.gold.evidenceIds;
    const { sourceEvidenceIds, replay } = row.mnemic;
    return {
      questionId: question.id,
      checkpoint: question.checkpoint,
      kind: question.kind,
      goldEvidenceIds,
      mnemic: {
        outcome: mnemicOutcome,
        inputTokens: row.mnemic.inputTokens,
        traceId: row.mnemic.traceId ?? null,
        beliefVersionIds: row.mnemic.beliefVersionIds ?? null,
        sourceEvidenceIds: sourceEvidenceIds ?? null,
        ...(replay ? { replay } : {}),
        ...goldCoverage(goldEvidenceIds, delivered ? new Set(delivered) : null),
        retrievalAbstained: row.mnemic.retrievalAbstained ?? null,
      },
      vectorMemory: {
        outcome: vectorOutcome,
        inputTokens: row.vectorMemory.inputTokens,
        sessionIds: sessionIds ?? null,
        ...goldCoverage(goldEvidenceIds, selected),
      },
    } as const;
  });
}

function isGraded(outcome: Outcome | "ungraded") {
  return outcome !== "ungraded" && outcome !== "context-overflow";
}

type ProbeReviews = ReturnType<typeof reviewProbes>;
type ReviewMethod = "mnemic" | "vectorMemory";

function coverageOf(review: ProbeReviews[number], method: ReviewMethod) {
  const { selectedGoldEvidenceIds } = review[method];
  if (selectedGoldEvidenceIds === null) return "unknown";
  if (selectedGoldEvidenceIds.length === 0) return "none";
  return selectedGoldEvidenceIds.length === review.goldEvidenceIds.length ? "complete" : "partial";
}

// Keep only the grade and coverage class between arms, including legacy unknown coverage.
export function summarizeSurvivalProbes(validated: ReturnType<typeof validateGradedSurvivalPair>) {
  return new Map(
    reviewProbes(validated).map((review) => [
      review.questionId,
      { outcome: review.mnemic.outcome, goldCoverage: coverageOf(review, "mnemic") },
    ]),
  );
}

// Count each method's graded misses even if its counterpart could not be graded.
function missedQuestions(reviews: ProbeReviews, method: ReviewMethod) {
  const groups: Record<ReturnType<typeof coverageOf>, string[]> = {
    complete: [],
    partial: [],
    none: [],
    unknown: [],
  };
  for (const review of reviews) {
    const { outcome } = review[method];
    if (outcome !== "incorrect" && outcome !== "abstain") continue;
    groups[coverageOf(review, method)].push(review.questionId);
  }
  return groups;
}

function explainTransitions(
  transitions: ReturnType<typeof scoreMemorySurvival>["transitions"],
  reviews: ProbeReviews,
) {
  // Either endpoint may be absent from the filtered questionReviews output.
  const byId = new Map(reviews.map((review) => [review.questionId, review]));
  function explain(summary: (typeof transitions)[number]["mnemic"], method: ReviewMethod) {
    const withCoverage = (pair: (typeof summary.gains)[number]) => ({
      ...pair,
      fromCoverage: coverageOf(byId.get(pair.fromQuestionId)!, method),
      toCoverage: coverageOf(byId.get(pair.toQuestionId)!, method),
    });
    return {
      ...summary,
      gains: summary.gains.map(withCoverage),
      losses: summary.losses.map(withCoverage),
    };
  }
  return transitions.map((t) => ({
    ...t,
    mnemic: explain(t.mnemic, "mnemic"),
    vectorMemory: explain(t.vectorMemory, "vectorMemory"),
  }));
}

function checkpointDiagnostics(reviews: ProbeReviews) {
  const mnemicOnlyCorrectIds: string[] = [];
  const vectorOnlyCorrectIds: string[] = [];
  const bothMissedIds: string[] = [];
  const excludedIds: string[] = [];
  let bothCorrect = 0;
  for (const { questionId, mnemic, vectorMemory } of reviews) {
    if (!isGraded(mnemic.outcome) || !isGraded(vectorMemory.outcome)) {
      excludedIds.push(questionId);
    } else if (mnemic.outcome === "correct" && vectorMemory.outcome === "correct") {
      bothCorrect++;
    } else if (mnemic.outcome === "correct") {
      mnemicOnlyCorrectIds.push(questionId);
    } else if (vectorMemory.outcome === "correct") {
      vectorOnlyCorrectIds.push(questionId);
    } else {
      bothMissedIds.push(questionId);
    }
  }
  return {
    selectedQuestions: reviews.length,
    jointlyGradedQuestions: reviews.length - excludedIds.length,
    bothCorrect,
    mnemicOnlyCorrectIds,
    vectorOnlyCorrectIds,
    bothMissedIds,
    excludedIds,
    missesByGoldCoverage: {
      mnemic: missedQuestions(reviews, "mnemic"),
      vectorMemory: missedQuestions(reviews, "vectorMemory"),
    },
  };
}

export type SurvivalContextCheck = (
  submission: ReturnType<typeof validateGradedSurvivalPair>,
) => void;

export function scoreSurvivalPair(input: unknown, checkContext?: SurvivalContextCheck) {
  const validated = validateGradedSurvivalPair(input);
  checkContext?.(validated);
  return scoreValidatedSurvivalPair(validated);
}

export function scoreValidatedSurvivalPair(
  validated: ReturnType<typeof validateGradedSurvivalPair>,
) {
  const { pair, outcomes } = validated;
  const runs = methods.map((method) => ({
    method,
    outcomes: Array.from(outcomes[method], ([questionId, outcome]) => ({ questionId, outcome })),
  }));
  const score = scoreMemorySurvival({
    schemaVersion: pair.schemaVersion,
    datasetId: pair.datasetId,
    generationModel: pair.generationModel,
    seed: pair.seed,
    runs,
  });
  const reviews = reviewProbes(validated);
  return {
    ...score,
    transitions: explainTransitions(score.transitions, reviews),
    checkpoints: score.checkpoints.map((entry) => ({
      ...entry,
      diagnostics: checkpointDiagnostics(
        reviews.filter((review) => review.checkpoint === entry.checkpoint),
      ),
    })),
    embeddingModel: pair.embeddingModel,
    extractionModel: pair.extractionModel,
    inputTokenBudget: pair.inputTokenBudget,
    ...(pair.tokenCounter && { tokenCounter: pair.tokenCounter }),
    topK: pair.topK,
    ...(pair.resolutionProfile ? { resolutionProfile: pair.resolutionProfile } : {}),
    ...(pair.decayProfile ? { decayProfile: pair.decayProfile } : {}),
    ...survivalScoreUsage(pair),
    ...(pair.modelCallBudget ? { modelCallBudget: pair.modelCallBudget } : {}),
    ...(pair.metering ? { metering: pair.metering } : {}),
    ...(pair.mnemicFlagsSnapshot ? { mnemicFlagsSnapshot: pair.mnemicFlagsSnapshot } : {}),
    questionReviews: reviews.filter(
      ({ mnemic, vectorMemory }) =>
        mnemic.outcome !== "correct" || vectorMemory.outcome !== "correct",
    ),
  };
}
