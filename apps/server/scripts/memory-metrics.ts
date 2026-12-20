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

// Each withdrawal probe counts once, even if both withdrawn choices were delivered.
export function scorePostDeletion(probes: readonly z.infer<typeof question>[]) {
  const abstainedWithStaleIds: string[] = [];
  const abstainedWithoutStaleIds: string[] = [];
  const answeredWithStaleIds: string[] = [];
  const answeredWithoutStaleIds: string[] = [];
  for (const probe of probes) {
    const exposed = probe.staleFactIds.some((id) => probe.recalledFactIds.includes(id));
    if (probe.observed === "abstain") {
      (exposed ? abstainedWithStaleIds : abstainedWithoutStaleIds).push(probe.id);
    } else {
      (exposed ? answeredWithStaleIds : answeredWithoutStaleIds).push(probe.id);
    }
  }
  return {
    abstentionAccuracy: rate(
      abstainedWithStaleIds.length + abstainedWithoutStaleIds.length,
      probes.length,
    ),
    staleExposureRate: rate(
      abstainedWithStaleIds.length + answeredWithStaleIds.length,
      probes.length,
    ),
    abstainedWithStaleIds,
    abstainedWithoutStaleIds,
    answeredWithStaleIds,
    answeredWithoutStaleIds,
  };
}
