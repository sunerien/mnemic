import { isDeepStrictEqual } from "node:util";
import { reviewedBaselinePrompt } from "./context-baselines.js";
import { runEvaluation } from "./evaluation-cli.js";
import { loadEvaluationCounter } from "./evaluation-counter.js";
import { buildMemorySurvivalDataset } from "./memory-survival-dataset.js";
import type { SurvivalContextCheck } from "./survival-pair-scoring.js";

const verifyVectorContext: SurvivalContextCheck = ({ pair, probes }) => {
  if (!probes.length) throw Error("EMPTY_SURVIVAL_CONTEXT");
  const counter = loadEvaluationCounter(pair.generationModel);
  if (!pair.tokenCounter || !isDeepStrictEqual(pair.tokenCounter, counter.tokenCounter))
    throw Error("INVALID_SURVIVAL_COUNTER");

  // Pair validation has checked project ownership, order and cutoff for every selected ID.
  // Use the frozen sources, never the editable review text.
  const sessions = new Map(
    buildMemorySurvivalDataset().projects.flatMap((project) =>
      project.sessions.map((session) => [session.id, session] as const),
    ),
  );
  for (const {
    question,
    row: { vectorMemory },
  } of probes) {
    const { sessionIds, inputTokens } = vectorMemory;
    if (!sessionIds || sessionIds.length !== Math.min(pair.topK, question.checkpoint))
      throw Error("INCOMPLETE_SURVIVAL_VECTOR_CONTEXT");
    const sourceSessions = sessionIds.map((id) => sessions.get(id)!);
    const messages = reviewedBaselinePrompt({ question, sourceSessions });
    if (counter.countInputTokens(messages) !== inputTokens)
      throw Error("INVALID_SURVIVAL_VECTOR_COUNT");
  }
};

export async function runSurvivalReport(
  score: (input: unknown, checkContext?: SurvivalContextCheck) => object,
  errorCode: string,
) {
  await runEvaluation((input) => {
    const args = process.argv.slice(2);
    if (!args.length) return score(input);
    if (args.length !== 1 || args[0] !== "--verify-context") throw Error("INVALID_ARGUMENTS");
    return score(input, verifyVectorContext);
  }, errorCode);
}
