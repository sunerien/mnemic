import { expect, it, vi } from "vitest";
import { runMem0Baseline } from "../scripts/context-baselines.js";
import { buildMemoryBenchmark } from "../scripts/memory-benchmark.js";

type Message = Readonly<{ role: string; content: string }>;
type Candidate = Readonly<{ id: string; text: string }>;
const database = buildMemoryBenchmark().projects[0]!;
const options = { inputTokenBudget: 20, candidateLimit: 2, topK: 1 };

function model() {
  return {
    extract: vi.fn((_messages: readonly string[]): unknown => []),
    classify: vi.fn((_fact: string, _candidates: readonly Candidate[]): unknown => ({
      operation: "ADD",
    })),
    embed: vi.fn((_text: string): readonly number[] => [1, 0]),
    countInputTokens: vi.fn((messages: readonly Message[]) => messages.length),
    answer: vi.fn((_messages: readonly Message[]) => "offline answer"),
  };
}

it("answers from the right cutoff even when a later question revisits an earlier snapshot", async () => {
  const adapter = model();
  adapter.extract
    .mockReturnValueOnce(["Use PostgreSQL"])
    .mockReturnValueOnce([])
    .mockReturnValueOnce(["Use SQLite"])
    .mockReturnValueOnce(["Remove the database decision"]);
  adapter.classify
    .mockReturnValueOnce({ operation: "ADD" })
    .mockReturnValueOnce({ operation: "UPDATE", targetId: "memory-1" })
    .mockReturnValueOnce({ operation: "DELETE", targetId: "memory-1" });
  adapter.answer.mockImplementationOnce(() => {
    expect(adapter.extract).toHaveBeenCalledTimes(2);
    return "before";
  });

  const report = await runMem0Baseline(
    { ...options, questionIds: database.questions.map(({ id }) => id) },
    adapter,
  );
  expect(adapter.extract).toHaveBeenCalledTimes(4);
  expect(report.rows.map(({ baseline }) => baseline)).toEqual(Array(5).fill("mem0-style"));
  expect(report.rows.map(({ sessionIds }) => sessionIds)).toEqual([
    ["database-decision"],
    ["database-correction"],
    ["database-correction"],
    [],
    ["database-correction"],
  ]);
  expect(report.rows).toMatchObject([
    { untilSessionId: "database-proposal", memoryIds: ["memory-1"], answer: "before" },
    { untilSessionId: "database-correction", memoryIds: ["memory-1"] },
    { untilSessionId: "database-correction", memoryIds: ["memory-1"] },
    { untilSessionId: "database-deletion", memoryIds: [] },
    { untilSessionId: "database-correction", memoryIds: ["memory-1"] },
  ]);
  expect(
    adapter.answer.mock.calls.map(([messages]) =>
      messages.slice(1, -1).map(({ content }) => content),
    ),
  ).toEqual([["Use PostgreSQL"], ["Use SQLite"], ["Use SQLite"], [], ["Use SQLite"]]);
  expect(
    report.writeReplay[0]?.sessions.map(({ memories }) => memories.map(({ text }) => text)),
  ).toEqual([["Use PostgreSQL"], ["Use PostgreSQL"], ["Use SQLite"], []]);
});

it("ranks active facts by cosine and shares the complete prompt budget", async () => {
  const adapter = model();
  adapter.extract.mockReturnValueOnce(["well aligned", "large magnitude"]);
  adapter.embed.mockImplementation((text) => {
    if (text === "well aligned") return [8, 6];
    if (text === "large magnitude") return [300, 400];
    return [1, 0];
  });
  const question = database.questions[0]!;
  const report = await runMem0Baseline(
    { ...options, questionIds: [question.id], inputTokenBudget: 3 },
    adapter,
  );
  expect(report.rows).toMatchObject([
    {
      memoryIds: ["memory-1"],
      sessionIds: ["database-decision"],
      inputTokens: 3,
      status: "answered",
    },
  ]);
  expect(adapter.answer.mock.calls[0]?.[0].slice(1)).toEqual([
    { role: "user", content: "well aligned" },
    { role: "user", content: question.text },
  ]);
  expect(adapter.answer.mock.calls[0]?.[0]).toBe(adapter.countInputTokens.mock.calls[0]?.[0]);
  expect(adapter.embed.mock.calls.flat()).toEqual([
    "well aligned",
    "large magnitude",
    question.text,
  ]);
});

it("records the delivered memory selection and skips generation on overflow", async () => {
  const adapter = model();
  adapter.extract.mockReturnValueOnce(["a fact"]);
  const report = await runMem0Baseline(
    { ...options, questionIds: [database.questions[0]!.id], inputTokenBudget: 2 },
    adapter,
  );
  expect(report.rows).toMatchObject([
    {
      memoryIds: ["memory-1"],
      untilSessionId: "database-proposal",
      inputTokens: 3,
      status: "context-overflow",
    },
  ]);
  expect(adapter.answer).not.toHaveBeenCalled();
  expect(report.writeReplay[0]?.sessions).toHaveLength(2);
});

it.each([
  { ...options, topK: 0 },
  { ...options, candidateLimit: 0 },
  { ...options, questionIds: ["unknown"] },
])("rejects invalid run options before write replay", async (input) => {
  const adapter = model();
  await expect(runMem0Baseline(input, adapter)).rejects.toThrow();
  expect(adapter.extract).not.toHaveBeenCalled();
});

it("answers all 100 questions with a single replay of each source session", async () => {
  const adapter = model();
  adapter.extract.mockReturnValue(["a fact"]);
  const report = await runMem0Baseline(options, adapter);
  expect(report.rows).toHaveLength(100);
  expect(adapter.extract).toHaveBeenCalledTimes(80);
  expect(adapter.answer).toHaveBeenCalledTimes(100);
  expect(report.writeReplay).toHaveLength(20);
  expect(adapter.classify.mock.calls.filter(([, candidates]) => !candidates.length)).toHaveLength(
    20,
  );
});
