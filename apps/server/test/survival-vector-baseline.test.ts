import { expect, it, vi } from "vitest";
import { runSurvivalVectorBaseline } from "../scripts/context-baselines.js";
import { buildMemorySurvivalDataset } from "../scripts/memory-survival-dataset.js";

const dataset = buildMemorySurvivalDataset();
const [project, other] = dataset.projects;
const checkpoints = [50, 100, 500] as const;
const questions = project!.questions.filter(({ kind }) => kind === "current-choice");
const options = { inputTokenBudget: 20, topK: 1 };

function offlineModel() {
  const scores = new Map(
    project!.sessions.map(({ messages }, index) => [messages[0].text, index + 1]),
  );
  return {
    embed: vi.fn((text: string) => {
      const ordinal = scores.get(text);
      return ordinal === undefined ? [1, 0] : [ordinal, 1];
    }),
    countInputTokens: vi.fn((messages: readonly unknown[]) => messages.length),
    answer: vi.fn((_messages: readonly { role: string; content: string }[]) => "offline answer"),
  };
}

it("retrieves only the visible prefix and reuses source embeddings across checkpoints", async () => {
  const model = offlineModel();
  const report = await runSurvivalVectorBaseline(
    { ...options, questionIds: questions.map(({ id }) => id).reverse() },
    model,
  );
  expect(report).toMatchObject({ datasetId: "mnemic-survival-v1", topK: 1 });
  expect(report.rows).toEqual(
    checkpoints.map((cutoff, index) => ({
      baseline: "vector-memory",
      questionId: questions[index]!.id,
      sessionIds: [project!.sessions[cutoff - 1]!.id],
      inputTokens: 3,
      answer: "offline answer",
      status: "answered",
    })),
  );
  expect(model.embed).toHaveBeenCalledTimes(503);
  expect(
    model.answer.mock.calls.map(([messages]) => messages.slice(1).map(({ content }) => content)),
  ).toEqual(
    checkpoints.map((cutoff, index) => [
      project!.sessions[cutoff - 1]!.messages[0].text,
      questions[index]!.text,
    ]),
  );
});

it("runs every survival question without retrieving from a different project", async () => {
  const model = offlineModel();
  const report = await runSurvivalVectorBaseline(options, model);
  const expectedIds = dataset.projects.flatMap(({ questions }) => questions.map(({ id }) => id));
  expect(report.rows.map(({ questionId }) => questionId)).toEqual(expectedIds);
  expect(report.rows).toHaveLength(180);
  expect(model.embed).toHaveBeenCalledTimes(10_180);
  expect(model.answer).toHaveBeenCalledTimes(180);
  const otherQuestions = new Set(other!.questions.map(({ id }) => id));
  expect(
    report.rows
      .filter(({ questionId }) => otherQuestions.has(questionId))
      .map(({ sessionIds }) => sessionIds),
  ).toEqual(other!.questions.map(() => [other!.sessions[0]!.id]));
});

it("reports overflow without calling generation", async () => {
  const model = offlineModel();
  const [question] = questions;
  const report = await runSurvivalVectorBaseline(
    { ...options, inputTokenBudget: 2, questionIds: [question!.id] },
    model,
  );
  expect(report.rows).toEqual([
    {
      baseline: "vector-memory",
      questionId: question!.id,
      sessionIds: [project!.sessions[49]!.id],
      inputTokens: 3,
      status: "context-overflow",
    },
  ]);
  expect(model.answer).not.toHaveBeenCalled();
});

it("rejects question IDs from the other benchmark before calling the adapter", async () => {
  const model = offlineModel();
  await expect(
    runSurvivalVectorBaseline(
      { ...options, questionIds: [questions[0]!.id, "database-before-correction"] },
      model,
    ),
  ).rejects.toThrow("UNKNOWN_BENCHMARK_QUESTION");
  expect(model.embed).not.toHaveBeenCalled();
  expect(model.countInputTokens).not.toHaveBeenCalled();
  expect(model.answer).not.toHaveBeenCalled();
});
