import { DEFAULT_FEATURE_FLAGS } from "@mnemic/shared/flags";
import { buildMemorySurvivalDataset } from "../../scripts/memory-survival-dataset.js";

export const { datasetId, projects } = buildMemorySurvivalDataset();

export function uuid(n: number) {
  return "01956fd4-265a-76f0-9afa-" + String(n).padStart(12, "0");
}

export function submission(index: number, from = 0, to = 9) {
  const questions = projects[index]!.questions.slice(from, to);
  const rows = questions.map(({ id, untilSessionId }, offset) => {
    const result = {
      questionId: id,
      status: "answered",
      inputTokens: 15,
      answer: "private-answer",
    };
    return {
      questionId: id,
      mnemic: {
        ...result,
        untilSessionId,
        projectId: uuid(index),
        traceId: uuid(100 + 10 * index + from + offset),
        beliefVersionIds: [] as string[],
        sourceEvidenceIds: [] as string[],
      },
      vectorMemory: { ...result, baseline: "vector-memory", sessionIds: [] as string[] },
    };
  });
  return {
    pair: {
      schemaVersion: 1,
      datasetId,
      generationModel: "offline-answer",
      embeddingModel: "offline-embed",
      extractionModel: "offline-extract",
      seed: 12,
      inputTokenBudget: 50,
      topK: 3,
      mnemicFlagsSnapshot: {
        schema_version: 1,
        revision: index,
        flags: { ...DEFAULT_FEATURE_FLAGS },
      },
      modelCallBudget: { limit: 2000 + index, used: 1100 + index },
      rows,
    },
    grades: questions.flatMap(({ id, checkpoint }) => [
      {
        questionId: id,
        method: "mnemic",
        outcome: index < (checkpoint === 50 ? 16 : 14) ? "correct" : "incorrect",
      },
      { questionId: id, method: "vector-memory", outcome: index < 13 ? "correct" : "abstain" },
    ]),
  };
}
