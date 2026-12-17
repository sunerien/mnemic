import { expect, it, vi } from "vitest";
import type { Message } from "../scripts/benchmark-answer.js";
import {
  runMemoryBaselineSuite,
  runMemoryBaselineSuiteByMethod,
} from "../scripts/context-baselines.js";
import { prepareMemoryBaselineReview } from "../scripts/memory-baseline-review.js";
import { buildMemoryBenchmark } from "../scripts/memory-benchmark.js";

const benchmark = buildMemoryBenchmark();
const database = benchmark.projects[0]!;
const [earlier, later] = database.questions;
const methods = ["no-memory", "sliding-window", "full-context", "vector-memory", "mem0-style"];
const options = {
  inputTokenBudget: 100,
  windowSessionCount: 1,
  topK: 1,
  candidateLimit: 1,
  generationModel: "offline-answer",
  embeddingModel: "offline-embed",
  mem0ExtractionModel: "offline-extract",
  mem0ClassificationModel: "offline-classify",
  seed: 31,
};

function offlineModel() {
  return {
    answer: vi.fn((messages: readonly Message[]) => messages.at(-1)!.content),
    countInputTokens: vi.fn((messages: readonly Message[]) => messages.length),
    embed: vi.fn((_text: string): readonly number[] => [1, 0]),
    extract: vi.fn((_messages: readonly string[]): unknown => []),
    classify: vi.fn((_fact: string, _candidates: readonly unknown[]): unknown => ({
      operation: "ADD",
    })),
  };
}

it("executes all five methods on the same ordered questions and keeps their evidence", async () => {
  const model = offlineModel();
  model.extract.mockReturnValueOnce(["Approved PostgreSQL"]).mockReturnValueOnce([]);
  model.extract.mockReturnValueOnce(["Approved SQLite"]);
  model.classify.mockReturnValueOnce({ operation: "ADD" });
  model.classify.mockReturnValueOnce({ operation: "UPDATE", targetId: "memory-1" });

  const result = await runMemoryBaselineSuite(
    { ...options, questionIds: [later!.id, earlier!.id] },
    model,
  );
  expect(result).toMatchObject({
    ...options,
    datasetId: "mnemic-synthetic-v1",
    questionIds: [earlier!.id, later!.id],
    fullContextOverflowQuestionIds: [],
  });
  expect(result.rows).toHaveLength(10);
  for (const baseline of methods) {
    expect(result.rows.filter((row) => row.baseline === baseline)).toMatchObject(
      [earlier!, later!].map((question) => ({
        questionId: question.id,
        status: "answered",
        answer: question.text,
      })),
    );
  }
  expect(model.answer).toHaveBeenCalledTimes(10);
  expect(model.countInputTokens).toHaveBeenCalledTimes(10);
  const texts = database.sessions.slice(0, 3).map(({ messages }) => messages[0].text);
  expect(
    model.answer.mock.calls.map(([messages]) => messages.slice(1, -1).map((m) => m.content)),
  ).toContainEqual(texts);
  expect(model.extract.mock.calls.map(([messages]) => messages)).toEqual(
    texts.map((text) => [text]),
  );
  expect(result.rows.filter(({ baseline }) => baseline === "vector-memory")).toMatchObject([
    { sessionIds: ["database-decision"] },
    { sessionIds: ["database-decision"] },
  ]);
  expect(result.rows.filter(({ baseline }) => baseline === "mem0-style")).toMatchObject([
    { memoryIds: ["memory-1"], sessionIds: ["database-decision"] },
    { memoryIds: ["memory-1"], sessionIds: ["database-correction"] },
  ]);
  expect(result.writeReplay[0]?.sessions.at(-1)?.memories).toMatchObject([
    { id: "memory-1", text: "Approved SQLite" },
  ]);
});

it("reports full-context overflow for comparison and only generates requests within budget", async () => {
  const model = offlineModel();
  const result = await runMemoryBaselineSuite(
    { ...options, questionIds: [later!.id], inputTokenBudget: 4 },
    model,
  );
  expect(result.fullContextOverflowQuestionIds).toEqual([later!.id]);
  expect(result.rows.find(({ baseline }) => baseline === "full-context")).toEqual({
    questionId: later!.id,
    baseline: "full-context",
    sessionIds: ["database-decision", "database-proposal", "database-correction"],
    inputTokens: 5,
    status: "context-overflow",
  });
  expect(model.answer).toHaveBeenCalledTimes(4);
  expect(model.answer.mock.calls.every(([messages]) => messages.length <= 4)).toBe(true);
});

it("executes all 500 baseline requests on the full dataset", async () => {
  const model = offlineModel();
  const report = await runMemoryBaselineSuite(options, model);
  expect(report.questionIds).toEqual(
    benchmark.projects.flatMap(({ questions }) => questions.map(({ id }) => id)),
  );
  expect(report.rows).toHaveLength(500);
  expect(
    new Set(report.rows.map(({ questionId, baseline }) => questionId + ":" + baseline)).size,
  ).toBe(500);
  expect(model.answer).toHaveBeenCalledTimes(500);
  const review = prepareMemoryBaselineReview(report);
  expect(review.rows.filter(({ annotation }) => annotation !== null)).toHaveLength(500);
  const abstentions = review.rows.filter(({ question }) => question.gold.expected === "abstain");
  expect(abstentions).toHaveLength(200);
  expect(abstentions.every(({ referenceAnswer }) => referenceAnswer === null)).toBe(true);
});

it.each([
  { candidateLimit: 0 },
  { topK: 0 },
  { seed: 1.5 },
  { mem0ClassificationModel: " " },
  { questionIds: [later!.id, "unknown"] },
])("validates the complete suite before model calls (%j)", async (bad) => {
  const model = offlineModel();
  await expect(runMemoryBaselineSuite({ ...options, ...bad }, model)).rejects.toThrow();
  for (const call of Object.values(model)) expect(call).not.toHaveBeenCalled();
});

it("attributes identical prompts and cached embeddings to the method that requested them", async () => {
  const adapters = new Map(methods.map((method) => [method, offlineModel()]));
  const mem0 = adapters.get("mem0-style")!;
  mem0.extract.mockReturnValue(["fact"]);
  const result = await runMemoryBaselineSuiteByMethod(
    {
      ...options,
      questionIds: [earlier!.id, later!.id],
      windowSessionCount: 3,
      inputTokenBudget: 4,
    },
    (method) => adapters.get(method)!,
  );
  const sliding = adapters.get("sliding-window")!;
  const full = adapters.get("full-context")!;
  expect(sliding.answer.mock.calls).toEqual(full.answer.mock.calls);
  expect(full.answer).toHaveBeenCalledTimes(1);
  expect(sliding.countInputTokens).toHaveBeenCalledTimes(2);
  expect(full.countInputTokens).toHaveBeenCalledTimes(2);
  expect(adapters.get("no-memory")!.answer).toHaveBeenCalledTimes(2);
  const vector = adapters.get("vector-memory")!;
  expect(vector.embed).toHaveBeenCalledTimes(5);
  expect(vector.answer).toHaveBeenCalledTimes(2);
  expect(vector.extract).not.toHaveBeenCalled();
  expect(mem0.extract).toHaveBeenCalledTimes(3);
  expect(mem0.classify).toHaveBeenCalledTimes(3);
  expect(mem0.embed).toHaveBeenCalledTimes(5);
  expect(mem0.answer).toHaveBeenCalledTimes(2);
  expect(result.fullContextOverflowQuestionIds).toEqual([later!.id]);
});
