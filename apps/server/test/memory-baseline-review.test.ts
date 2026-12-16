import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, it, vi } from "vitest";
import { runMemoryBaselineSuite } from "../scripts/context-baselines.js";
import { buildMemoryBenchmark } from "../scripts/memory-benchmark.js";
import { prepareMemoryBaselineReview } from "../scripts/memory-baseline-review.js";

const project = buildMemoryBenchmark().projects[0]!;
const question = project.questions[1]!;
const sessions = project.sessions.slice(0, 3);

function artifact(inputTokenBudget = 8) {
  const extract = vi
    .fn()
    .mockReturnValueOnce(["Original decision", "Unchanged fact"])
    .mockReturnValueOnce(["Repeated fact"])
    .mockReturnValueOnce(["Corrected decision", "Withdrawn fact"]);
  const classify = vi
    .fn()
    .mockReturnValueOnce({ operation: "ADD" })
    .mockReturnValueOnce({ operation: "ADD" })
    .mockReturnValueOnce({ operation: "NOOP" })
    .mockReturnValueOnce({ operation: "UPDATE", targetId: "memory-1" })
    .mockReturnValueOnce({ operation: "DELETE", targetId: "memory-2" });
  return runMemoryBaselineSuite(
    {
      inputTokenBudget,
      windowSessionCount: 1,
      topK: 1,
      candidateLimit: 2,
      generationModel: "offline-answer",
      embeddingModel: "offline-embedding",
      mem0ExtractionModel: "offline-extraction",
      mem0ClassificationModel: "offline-classification",
      seed: 7,
      questionIds: [question.id],
    },
    {
      answer: () => "Observed answer",
      countInputTokens: (messages) => messages.length,
      embed: () => [1, 0],
      extract,
      classify,
    },
  );
}

it("pairs the five observed answers with canonical gold, delivered evidence and empty labels", async () => {
  const report = prepareMemoryBaselineReview(await artifact());
  expect(report).toMatchObject({
    datasetId: "mnemic-synthetic-v1",
    seed: 7,
    questionIds: [question.id],
  });
  expect(report.rows).toHaveLength(5);
  for (const row of report.rows) {
    expect(row).toMatchObject({
      question,
      status: "answered",
      answer: "Observed answer",
      annotation: {
        id: question.id,
        kind: question.kind,
        expected: question.gold.expected,
        staleFactIds: question.gold.staleFactIds,
        observed: null,
        recalledFactIds: null,
      },
    });
  }
  expect(report.rows.find((row) => row.baseline === "full-context")).toMatchObject({
    sourceSessions: sessions,
    referenceAnswer: project.facts[1]!.value,
  });
  expect(report.rows.find((row) => row.baseline === "mem0-style")).toMatchObject({
    sourceSessions: [sessions[2]],
    memories: [{ id: "memory-1", text: "Corrected decision", sourceSessionId: sessions[2]!.id }],
  });
  expect(report.rows.find((row) => row.baseline === "no-memory")).toMatchObject({
    sourceSessions: [],
  });
  expect(report.mem0Writes.map(({ operation, label }) => [operation, label])).toEqual([
    ["ADD", null],
    ["ADD", null],
    ["UPDATE", null],
    ["DELETE", null],
  ]);
  expect(new Set(report.mem0Writes.map(({ id }) => id)).size).toBe(4);
  expect(report.mem0Writes[2]).toMatchObject({
    fact: "Corrected decision",
    sourceSession: sessions[2],
  });
});

it("preserves planned evidence without an answer annotation on overflow", async () => {
  const report = prepareMemoryBaselineReview(await artifact(4));
  const full = report.rows.find((row) => row.baseline === "full-context");
  expect(report.fullContextOverflowQuestionIds).toEqual([question.id]);
  expect(full).toMatchObject({
    status: "context-overflow",
    inputTokens: 5,
    sourceSessions: sessions,
    annotation: null,
  });
  expect(full).not.toHaveProperty("answer");
  expect(report.rows.filter((row) => row.annotation !== null)).toHaveLength(4);
});

type Artifact = Awaited<ReturnType<typeof artifact>>;
it.each<[string, (input: Artifact) => void]>([
  [
    "duplicate method",
    (input) => {
      input.rows[1] = input.rows[0]!;
    },
  ],
  [
    "missing result",
    (input) => {
      input.rows.pop();
    },
  ],
  [
    "false overflow",
    (input) => {
      input.fullContextOverflowQuestionIds.push(question.id);
    },
  ],
  [
    "budget inconsistency",
    (input) => {
      input.rows[0]!.inputTokens = 9;
    },
  ],
  [
    "incomplete full context",
    (input) => {
      input.rows.find((row) => row.baseline === "full-context")!.sessionIds.pop();
    },
  ],
  [
    "future vector evidence",
    (input) => {
      input.rows.find((row) => row.baseline === "vector-memory")!.sessionIds = [
        project.sessions[3]!.id,
      ];
    },
  ],
  [
    "unknown Mem0 memory",
    (input) => {
      const row = input.rows.find((entry) => entry.baseline === "mem0-style");
      if (row?.baseline === "mem0-style") row.memoryIds = ["memory-99"];
    },
  ],
  [
    "future source in a snapshot",
    (input) => {
      input.writeReplay[0]!.sessions[2]!.memories[0] = {
        ...input.writeReplay[0]!.sessions[2]!.memories[0]!,
        sourceSessionId: project.sessions[3]!.id,
      };
    },
  ],
])("rejects %s", async (_name, corrupt) => {
  const input = await artifact();
  corrupt(input);
  expect(() => prepareMemoryBaselineReview(input)).toThrow();
});

it("exposes the generated review as stdin/stdout JSON and returns a fixed error for invalid input", async () => {
  function run(input: unknown) {
    return spawnSync(
      process.execPath,
      ["--import", "tsx", "scripts/prepare-memory-baseline-review.ts"],
      {
        cwd: fileURLToPath(new URL("..", import.meta.url)),
        input: JSON.stringify(input),
        encoding: "utf8",
      },
    );
  }
  const result = run(await artifact());
  expect(result.status).toBe(0);
  expect(result.stderr).toBe("");
  expect(JSON.parse(result.stdout).rows).toHaveLength(5);
  const invalid = run({ private: "untrusted input" });
  expect(invalid.status).toBe(1);
  expect(invalid.stdout).toBe("");
  expect(invalid.stderr).toBe("INVALID_MEMORY_BASELINE_REVIEW\n");
});
