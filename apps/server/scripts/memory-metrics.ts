import { z } from "zod";

const labelId = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/);

function distinct(values: readonly string[]): boolean {
  return new Set(values).size === values.length;
}

const factIds = z.array(labelId).max(200).refine(distinct);
const write = z.object({ id: labelId, label: z.enum(["relevant", "neutral", "noise"]) }).strict();
const question = z
  .object({
    id: labelId,
    kind: z.enum(["general", "conflict", "temporal"]),
    expected: z.enum(["answer", "abstain"]),
    observed: z.enum(["correct", "incorrect", "abstain"]),
    staleFactIds: factIds,
    recalledFactIds: factIds,
  })
  .strict()
  .refine(({ expected, observed }) => expected !== "abstain" || observed !== "correct");

export const memoryMetricAnnotationSchema = z
  .object({
    schemaVersion: z.literal(1),
    writes: z.array(write).max(10_000),
    questions: z.array(question).max(1000),
  })
  .strict()
  .refine(({ writes }) => distinct(writes.map((entry) => entry.id)))
  .refine(({ questions }) => distinct(questions.map((entry) => entry.id)));

const memoryMetricRunSchema = memoryMetricAnnotationSchema.refine(
  ({ writes, questions }) => writes.length + questions.length > 0,
);

function rate(numerator: number, denominator: number) {
  return { numerator, denominator, value: denominator === 0 ? null : numerator / denominator };
}

function answerAccuracy(questions: readonly z.infer<typeof question>[]) {
  return rate(questions.filter((entry) => entry.observed === "correct").length, questions.length);
}

export function scoreMemoryMetrics(input: unknown) {
  return scoreMemoryMetricRun(memoryMetricRunSchema.parse(input));
}

export function scoreMemoryMetricRun({
  schemaVersion,
  writes,
  questions,
}: z.infer<typeof memoryMetricRunSchema>) {
  return {
    schemaVersion,
    writePrecision: rate(
      writes.filter((entry) => entry.label === "relevant").length,
      writes.length,
    ),
    noiseRate: rate(writes.filter((entry) => entry.label === "noise").length, writes.length),
    ...scoreMemoryQuestionMetrics(questions),
  };
}

export function scoreMemoryQuestionMetrics(questions: readonly z.infer<typeof question>[]) {
  const answerable = questions.filter((entry) => entry.expected === "answer");
  let recalled = 0;
  let stale = 0;
  for (const entry of questions) {
    const staleFacts = new Set(entry.staleFactIds);
    recalled += entry.recalledFactIds.length;
    stale += entry.recalledFactIds.filter((id) => staleFacts.has(id)).length;
  }
  const correctAbstention = questions.filter(
    (entry) => (entry.expected === "abstain") === (entry.observed === "abstain"),
  ).length;

  return {
    conflictResolutionAccuracy: answerAccuracy(
      answerable.filter((entry) => entry.kind === "conflict"),
    ),
    temporalAccuracy: answerAccuracy(answerable.filter((entry) => entry.kind === "temporal")),
    staleRecallRate: rate(stale, recalled),
    abstentionAccuracy: rate(correctAbstention, questions.length),
  };
}

type Grade = z.infer<typeof question>;

function hasStaleFact(probe: Grade) {
  return probe.staleFactIds.some((id) => probe.recalledFactIds.includes(id));
}

export function analyzeCorrectionPairs(
  pairs: readonly { before: string; after: string }[],
  grades: ReadonlyMap<string, Grade>,
) {
  const outcomes = new Map<
    string,
    { correctBefore: boolean; correctAfter: boolean; exposed: boolean }
  >();
  const bothCorrectIds: string[] = [];
  const beforeOnlyCorrectIds: string[] = [];
  const afterOnlyCorrectIds: string[] = [];
  const neitherCorrectIds: string[] = [];
  const staleAfterIds: string[] = [];
  for (const pair of pairs) {
    const before = grades.get(pair.before)!;
    const after = grades.get(pair.after)!;
    const correctBefore = before.observed === "correct";
    const correctAfter = after.observed === "correct";
    const exposed = hasStaleFact(after);
    outcomes.set(after.id, { correctBefore, correctAfter, exposed });
    if (correctBefore) {
      (correctAfter ? bothCorrectIds : beforeOnlyCorrectIds).push(after.id);
    } else {
      (correctAfter ? afterOnlyCorrectIds : neitherCorrectIds).push(after.id);
    }
    if (exposed) staleAfterIds.push(after.id);
  }
  const summary = {
    bothCorrectRate: rate(bothCorrectIds.length, pairs.length),
    bothCorrectIds,
    beforeOnlyCorrectIds,
    afterOnlyCorrectIds,
    neitherCorrectIds,
    staleExposureRate: rate(staleAfterIds.length, pairs.length),
    staleAfterIds,
  };
  return { outcomes, summary };
}

// These probes share the same evidence cutoff, but ask about different effective dates.
export function analyzeTemporalPairs(
  pairs: readonly {
    historical: string;
    recent: string;
    historicalFactId: string;
    recentFactId: string;
  }[],
  grades: ReadonlyMap<string, Grade>,
) {
  const bothCorrectIds: string[] = [];
  const historicalOnlyCorrectIds: string[] = [];
  const recentOnlyCorrectIds: string[] = [];
  const neitherCorrectIds: string[] = [];
  const missingHistoricalGoldIds: string[] = [];
  const missingRecentGoldIds: string[] = [];
  let bothRecalled = 0;
  const outcomes = new Map<
    string,
    {
      historicalCorrect: boolean;
      recentCorrect: boolean;
      historicalGoldRecalled: boolean;
      recentGoldRecalled: boolean;
    }
  >();
  for (const pair of pairs) {
    const historical = grades.get(pair.historical)!;
    const recent = grades.get(pair.recent)!;
    const historicalCorrect = historical.observed === "correct";
    const recentCorrect = recent.observed === "correct";
    const historicalGoldRecalled = historical.recalledFactIds.includes(pair.historicalFactId);
    const recentGoldRecalled = recent.recalledFactIds.includes(pair.recentFactId);
    if (historicalCorrect) {
      (recentCorrect ? bothCorrectIds : historicalOnlyCorrectIds).push(historical.id);
    } else {
      (recentCorrect ? recentOnlyCorrectIds : neitherCorrectIds).push(historical.id);
    }
    if (!historicalGoldRecalled) missingHistoricalGoldIds.push(historical.id);
    if (!recentGoldRecalled) missingRecentGoldIds.push(historical.id);
    if (historicalGoldRecalled && recentGoldRecalled) bothRecalled++;
    outcomes.set(historical.id, {
      historicalCorrect,
      recentCorrect,
      historicalGoldRecalled,
      recentGoldRecalled,
    });
  }
  return {
    outcomes,
    summary: {
      bothCorrectRate: rate(bothCorrectIds.length, pairs.length),
      bothGoldRecalledRate: rate(bothRecalled, pairs.length),
      bothCorrectIds,
      historicalOnlyCorrectIds,
      recentOnlyCorrectIds,
      neitherCorrectIds,
      missingHistoricalGoldIds,
      missingRecentGoldIds,
    },
  };
}

// Synthetic v1 grades are checked against frozen gold before either report calls this.
export function analyzePostDeletion(questions: readonly z.infer<typeof question>[]) {
  const outcomes = new Map<string, { abstained: boolean; exposed: boolean }>();
  const abstainedWithStaleIds: string[] = [];
  const abstainedWithoutStaleIds: string[] = [];
  const answeredWithStaleIds: string[] = [];
  const answeredWithoutStaleIds: string[] = [];
  for (const probe of questions) {
    // Exclude answerable corrections and unrecorded details with no withdrawn choices.
    if (probe.expected !== "abstain" || !probe.staleFactIds.length) continue;
    const abstained = probe.observed === "abstain";
    const exposed = hasStaleFact(probe);
    outcomes.set(probe.id, { abstained, exposed });
    if (abstained) {
      (exposed ? abstainedWithStaleIds : abstainedWithoutStaleIds).push(probe.id);
    } else {
      (exposed ? answeredWithStaleIds : answeredWithoutStaleIds).push(probe.id);
    }
  }
  const summary = {
    abstentionAccuracy: rate(
      abstainedWithStaleIds.length + abstainedWithoutStaleIds.length,
      outcomes.size,
    ),
    staleExposureRate: rate(
      abstainedWithStaleIds.length + answeredWithStaleIds.length,
      outcomes.size,
    ),
    abstainedWithStaleIds,
    abstainedWithoutStaleIds,
    answeredWithStaleIds,
    answeredWithoutStaleIds,
  };
  return { outcomes, summary };
}
