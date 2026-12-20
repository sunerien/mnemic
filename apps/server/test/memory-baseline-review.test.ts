import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, it, vi } from "vitest";
import { runMemoryBaselineSuite } from "../scripts/context-baselines.js";
import { buildMemoryBenchmark } from "../scripts/memory-benchmark.js";
import { prepareMemoryBaselineReview } from "../scripts/memory-baseline-review.js";

const projects = buildMemoryBenchmark().projects;
const project = projects[0]!;
const question = project.questions[1]!;
const sessions = project.sessions.slice(0, 3);

function artifact(inputTokenBudget = 8, questionIds = [question.id]) {
  const extract = vi
    .fn()
    .mockReturnValueOnce(["Original decision", "Unchanged fact"])
    .mockReturnValueOnce(["Repeated fact"])
    .mockReturnValueOnce(["Corrected decision", "Withdrawn fact"])
    .mockReturnValueOnce(["Another project"])
    .mockReturnValue([]);
  const classify = vi
    .fn()
    .mockReturnValueOnce({ operation: "ADD" })
    .mockReturnValueOnce({ operation: "ADD" })
    .mockReturnValueOnce({ operation: "NOOP" })
    .mockReturnValueOnce({ operation: "UPDATE", targetId: "memory-1" })
    .mockReturnValueOnce({ operation: "DELETE", targetId: "memory-2" })
    .mockReturnValueOnce({ operation: "ADD" });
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
      questionIds,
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
type Snapshot = Artifact["writeReplay"][number]["sessions"][number];

it.each<[string, (snapshot: Snapshot) => void]>([
  ["missing memory", ({ memories }) => memories.pop()],
  ["extra memory", ({ memories }) => memories.push({ ...memories[0]!, id: "extra" })],
  [
    "duplicate memory",
    ({ memories }) => {
      memories[1] = memories[0]!;
    },
  ],
  [
    "changed text after NOOP",
    ({ memories }) => {
      memories[0] = { ...memories[0]!, text: "Changed" };
    },
  ],
  [
    "wrong visible source",
    ({ memories, sessionId }) => {
      memories[0] = { ...memories[0]!, sourceSessionId: sessionId };
    },
  ],
  [
    "ADD over an active ID",
    ({ decisions }) =>
      decisions.push({ operation: "ADD", memoryId: "memory-1", fact: "Original decision" }),
  ],
  [
    "DELETE of an absent ID",
    ({ decisions }) =>
      decisions.push({ operation: "DELETE", memoryId: "absent", fact: "Withdrawn" }),
  ],
  [
    "UPDATE after DELETE",
    ({ decisions }) =>
      decisions.push(
        { operation: "DELETE", memoryId: "memory-2", fact: "Withdrawn" },
        { operation: "UPDATE", memoryId: "memory-2", fact: "Unchanged fact" },
      ),
  ],
])("rejects %s even between question cutoffs", async (_name, corrupt) => {
  const input = await artifact();
  corrupt(input.writeReplay[0]!.sessions[1]!);
  expect(() => prepareMemoryBaselineReview(input)).toThrow("INVALID_BASELINE_SNAPSHOT");
});

it("checks decision order and retired IDs even when the final state is unchanged", async () => {
  const input = await artifact();
  const first = input.writeReplay[0]!.sessions[0]!;
  first.memories.reverse();
  const transient = [
    { operation: "ADD", memoryId: "transient", fact: "Proposal" },
    { operation: "UPDATE", memoryId: "transient", fact: "Revision" },
    { operation: "DELETE", memoryId: "transient", fact: "Withdrawn" },
  ] as const;
  first.decisions.push(...transient);
  expect(prepareMemoryBaselineReview(input).mem0Writes).toHaveLength(7);
  input.writeReplay[0]!.sessions[2]!.decisions.push(...transient);
  expect(() => prepareMemoryBaselineReview(input)).toThrow("INVALID_BASELINE_SNAPSHOT");
});

it("keeps active targets project-local and allocated IDs unique across the run", async () => {
  const input = await artifact(8, [question.id, projects[1]!.questions[0]!.id]);
  expect(prepareMemoryBaselineReview(input).mem0Writes).toHaveLength(5);
  const other = input.writeReplay[1]!.sessions[0]!;
  other.decisions.unshift({ operation: "DELETE", memoryId: "memory-1", fact: "Foreign" });
  expect(() => prepareMemoryBaselineReview(input)).toThrow("INVALID_BASELINE_SNAPSHOT");
  other.decisions.shift();
  other.decisions.push(
    { operation: "ADD", memoryId: "memory-1", fact: "Reused" },
    { operation: "DELETE", memoryId: "memory-1", fact: "Withdrawn" },
  );
  expect(() => prepareMemoryBaselineReview(input)).toThrow("INVALID_BASELINE_SNAPSHOT");
});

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
  const input = await artifact();
  input.writeReplay[0]!.sessions[2]!.decisions[0]!.fact = "Private replacement";
  const inconsistent = run(input);
  expect(inconsistent.status).toBe(1);
  expect(inconsistent.stdout).toBe("");
  expect(inconsistent.stderr).toBe("INVALID_MEMORY_BASELINE_REVIEW\n");
});
