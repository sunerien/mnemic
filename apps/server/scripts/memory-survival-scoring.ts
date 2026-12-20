import { z } from "zod";
import { buildMemorySurvivalDataset } from "./memory-survival-dataset.js";

const inputSchema = z
  .object({
    schemaVersion: z.literal(1),
    datasetId: z.string().min(1),
    generationModel: z.string().trim().min(1),
    seed: z.number().int().safe(),
    runs: z
      .array(
        z
          .object({
            method: z.enum(["mnemic", "vector-memory"]),
            outcomes: z
              .array(
                z
                  .object({
                    questionId: z.string().min(1),
                    outcome: z.enum([
                      "correct",
                      "incorrect",
                      "abstain",
                      "context-overflow",
                      "error",
                    ]),
                  })
                  .strict(),
              )
              .max(180),
          })
          .strict(),
      )
      .length(2),
  })
  .strict();

type Run = z.infer<typeof inputSchema>["runs"][number];
type Outcome = Run["outcomes"][number]["outcome"];
type Unscored = "context-overflow" | "error" | "missing";
type Dataset = ReturnType<typeof buildMemorySurvivalDataset>;
type Question = Dataset["projects"][number]["questions"][number];
type Status = "pass" | "fail" | "insufficient-data";

const minimumAccuracy = { 50: 80, 100: 70, 500: 60 };

function counts(): Record<Outcome | "missing", number> {
  return { correct: 0, incorrect: 0, abstain: 0, "context-overflow": 0, error: 0, missing: 0 };
}

function summarize(questions: Question[], outcomes: ReadonlyMap<string, Outcome>) {
  const outcomeCounts = counts();
  const unscored: { questionId: string; reason: Unscored }[] = [];
  const byKind = new Map<Question["kind"], ReturnType<typeof counts>>();
  for (const { id, kind } of questions) {
    const outcome = outcomes.get(id) ?? "missing";
    outcomeCounts[outcome]++;
    const kindCounts = byKind.get(kind) ?? counts();
    kindCounts[outcome]++;
    byKind.set(kind, kindCounts);
    if (outcome === "missing" || outcome === "context-overflow" || outcome === "error") {
      unscored.push({ questionId: id, reason: outcome });
    }
  }
  return {
    expectedQuestions: questions.length,
    gradedQuestions: questions.length - unscored.length,
    accuracyPercent:
      unscored.length === 0 ? (outcomeCounts.correct * 100) / questions.length : null,
    outcomeCounts,
    unscored,
    byKind: Array.from(byKind, ([kind, outcomeCounts]) => ({ kind, outcomeCounts })),
  };
}

function statusOf(...criteria: (boolean | null)[]): Status {
  if (criteria.includes(false)) return "fail";
  if (criteria.includes(null)) return "insufficient-data";
  return "pass";
}

type ProbePair = { fromQuestionId: string; toQuestionId: string };

// Each project repeats the same three kinds of probe at every checkpoint.
function repeatedProbes(
  dataset: Dataset,
  fromCheckpoint: Question["checkpoint"],
  toCheckpoint: Question["checkpoint"],
) {
  const pairs: ProbePair[] = [];
  for (const { questions } of dataset.projects) {
    for (const from of questions) {
      if (from.checkpoint !== fromCheckpoint) continue;
      const to = questions.find((q) => q.checkpoint === toCheckpoint && q.kind === from.kind);
      if (!to) throw Error("Missing survival checkpoint probe");
      pairs.push({ fromQuestionId: from.id, toQuestionId: to.id });
    }
  }
  return pairs;
}

function summarizeChanges(pairs: ProbePair[], outcomes: ReadonlyMap<string, Outcome>) {
  const gains: ProbePair[] = [];
  const losses: ProbePair[] = [];
  let retainedCorrect = 0;
  let bothMissed = 0;
  for (const pair of pairs) {
    const before = outcomes.get(pair.fromQuestionId) === "correct";
    const after = outcomes.get(pair.toQuestionId) === "correct";
    if (before && after) retainedCorrect++;
    else if (before) losses.push(pair);
    else if (after) gains.push(pair);
    else bothMissed++;
  }
  const initiallyCorrect = retainedCorrect + losses.length;
  return {
    retainedCorrect,
    bothMissed,
    gains,
    losses,
    retentionPercent: initiallyCorrect ? (100 * retainedCorrect) / initiallyCorrect : null,
    deltaPercentagePoints: pairs.length
      ? (100 * (gains.length - losses.length)) / pairs.length
      : null,
  };
}

function compareCheckpoints(
  dataset: Dataset,
  mnemic: ReadonlyMap<string, Outcome>,
  vector: ReadonlyMap<string, Outcome>,
) {
  function graded(outcome: Outcome | undefined) {
    return outcome === "correct" || outcome === "incorrect" || outcome === "abstain";
  }
  const comparable = (id: string) => graded(mnemic.get(id)) && graded(vector.get(id));

  // Compare endpoints directly so a missing middle grade does not erase a long interval.
  return dataset.checkpoints.flatMap((fromCheckpoint, index) =>
    dataset.checkpoints.slice(index + 1).map((toCheckpoint) => {
      const probes = repeatedProbes(dataset, fromCheckpoint, toCheckpoint);
      const matched = probes.filter(
        ({ fromQuestionId, toQuestionId }) =>
          comparable(fromQuestionId) && comparable(toQuestionId),
      );
      return {
        fromCheckpoint,
        toCheckpoint,
        expectedProbes: probes.length,
        jointlyGradedProbes: matched.length,
        mnemic: summarizeChanges(matched, mnemic),
        vectorMemory: summarizeChanges(matched, vector),
      };
    }),
  );
}

export function scoreMemorySurvival(input: unknown) {
  const { runs, ...metadata } = inputSchema.parse(input);
  const dataset = buildMemorySurvivalDataset();
  if (metadata.datasetId !== dataset.datasetId) throw new Error("Unknown survival dataset");

  const questions = dataset.projects.flatMap((project) => project.questions);
  const questionIds = new Set(questions.map((question) => question.id));
  const byMethod = new Map<Run["method"], Map<string, Outcome>>();
  for (const { method, outcomes } of runs) {
    if (byMethod.has(method)) throw new Error("Duplicate survival method");
    const byQuestion = new Map<string, Outcome>();
    for (const { questionId, outcome } of outcomes) {
      if (!questionIds.has(questionId) || byQuestion.has(questionId)) {
        throw new Error("Unknown or duplicate survival question");
      }
      byQuestion.set(questionId, outcome);
    }
    byMethod.set(method, byQuestion);
  }

  const checkpoints = dataset.checkpoints.map((checkpoint) => {
    const probes = questions.filter((question) => question.checkpoint === checkpoint);
    const mnemic = summarize(probes, byMethod.get("mnemic")!);
    const vectorMemory = summarize(probes, byMethod.get("vector-memory")!);
    const minimumAccuracyPercent = minimumAccuracy[checkpoint];
    const shortfall = minimumAccuracyPercent * probes.length - mnemic.outcomeCounts.correct * 100;
    const lead = mnemic.outcomeCounts.correct - vectorMemory.outcomeCounts.correct;
    const meetsThreshold = mnemic.accuracyPercent === null ? null : shortfall <= 0;
    const beatsVectorMemory =
      mnemic.accuracyPercent === null || vectorMemory.accuracyPercent === null ? null : lead > 0;
    return {
      checkpoint,
      minimumAccuracyPercent,
      status: statusOf(meetsThreshold, beatsVectorMemory),
      meetsThreshold,
      beatsVectorMemory,
      shortfallPercentagePoints:
        meetsThreshold === null ? null : Math.max(0, shortfall) / probes.length,
      leadPercentagePoints: beatsVectorMemory === null ? null : (lead * 100) / probes.length,
      mnemic,
      vectorMemory,
    };
  });

  return {
    ...metadata,
    status: statusOf(
      ...checkpoints.map(({ status }) =>
        status === "insufficient-data" ? null : status === "pass",
      ),
    ),
    checkpoints,
    transitions: compareCheckpoints(
      dataset,
      byMethod.get("mnemic")!,
      byMethod.get("vector-memory")!,
    ),
  };
}
