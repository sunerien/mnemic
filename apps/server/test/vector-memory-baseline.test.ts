import { expect, it, vi } from "vitest";
import { runVectorMemoryBaseline } from "../scripts/context-baselines.js";
import { buildMemoryBenchmark } from "../scripts/memory-benchmark.js";

const options = {
  inputTokenBudget: 20,
  topK: 1,
  questionIds: ["database-before-correction", "database-after-correction"],
};
const benchmark = buildMemoryBenchmark();
const database = benchmark.projects[0]!;
const source = database.sessions.map((session) => session.messages[0].text);
const question = database.questions[0]!.text;

function offlineModel() {
  const vectors = new Map([
    [source[0], [8, 6]],
    [source[1], [300, 400]],
    [source[2], [1, 0]],
    [question, [1, 0]],
  ]);
  return {
    embed: vi.fn((text: string) => vectors.get(text) ?? [1, 0]),
    countInputTokens: vi.fn((messages: readonly unknown[]) => messages.length),
    answer: vi.fn((_messages: readonly { role: string; content: string }[]) => "offline answer"),
  };
}

it("ranks by cosine using only visible sessions and reuses session vectors", async () => {
  const model = offlineModel();
  model.answer.mockImplementationOnce(() => {
    expect(model.embed.mock.calls.flat()).toEqual([question, source[0], source[1]]);
    return "before";
  });
  const report = await runVectorMemoryBaseline(options, model);
  expect(report).toMatchObject({
    datasetId: "mnemic-synthetic-v1",
    topK: 1,
    rows: [
      {
        questionId: options.questionIds[0],
        baseline: "vector-memory",
        sessionIds: ["database-decision"],
        status: "answered",
        answer: "before",
      },
      {
        questionId: options.questionIds[1],
        baseline: "vector-memory",
        sessionIds: ["database-correction"],
        status: "answered",
      },
    ],
  });
  expect(model.embed.mock.calls.flat()).toEqual([
    question,
    source[0],
    source[1],
    question,
    source[2],
  ]);
  expect(
    model.answer.mock.calls.map(([messages]) => messages.slice(1).map(({ content }) => content)),
  ).toEqual([
    [source[0], question],
    [source[2], question],
  ]);
  expect(model.countInputTokens.mock.calls[1]?.[0]).toBe(model.answer.mock.calls[1]?.[0]);
});

it("breaks score ties by source order and supplies complete sessions chronologically", async () => {
  const model = offlineModel();
  model.embed.mockImplementation((text) =>
    text === source[2] || text === question ? [1, 0] : [1, 1],
  );
  const report = await runVectorMemoryBaseline({ ...options, topK: 2 }, model);
  expect(report.rows[1]?.sessionIds).toEqual(["database-decision", "database-correction"]);
  expect(model.answer.mock.calls[1]?.[0].slice(1).map(({ content }) => content)).toEqual([
    source[0],
    source[2],
    question,
  ]);
});

it("applies the shared budget to the entire retrieved context without truncating it", async () => {
  const model = offlineModel();
  const report = await runVectorMemoryBaseline({ ...options, topK: 2, inputTokenBudget: 3 }, model);
  expect(report.rows.map(({ status, inputTokens }) => [status, inputTokens])).toEqual([
    ["context-overflow", 4],
    ["context-overflow", 4],
  ]);
  expect(model.answer).not.toHaveBeenCalled();
});

it.each([
  { vector: [] },
  { vector: [0, 0] },
  { vector: [1, NaN] },
  { vector: [1, Infinity] },
  { vector: [1] },
])("rejects invalid or incompatible session vectors (%j) before generation", async ({ vector }) => {
  const model = offlineModel();
  model.embed.mockReturnValueOnce([1, 0]).mockReturnValueOnce(vector);
  await expect(runVectorMemoryBaseline(options, model)).rejects.toThrow(/EMBEDDING/);
  expect(model.answer).not.toHaveBeenCalled();
});

it.each([
  { ...options, topK: 0 },
  { ...options, questionIds: ["database-before-correction", "unknown"] },
])("validates the complete selection and limits before embedding", async (invalid) => {
  const model = offlineModel();
  await expect(runVectorMemoryBaseline(invalid, model)).rejects.toThrow();
  expect(model.embed).not.toHaveBeenCalled();
});

it("runs all 100 questions while embedding each of the 80 sessions once", async () => {
  const model = offlineModel();
  const report = await runVectorMemoryBaseline({ topK: 1, inputTokenBudget: 20 }, model);
  expect(report.rows).toHaveLength(100);
  expect(model.embed).toHaveBeenCalledTimes(180);
  expect(model.answer).toHaveBeenCalledTimes(100);
  const expected = benchmark.projects.flatMap((project) => project.questions.map(({ id }) => id));
  expect(report.rows.map(({ questionId }) => questionId)).toEqual(expected);
});
