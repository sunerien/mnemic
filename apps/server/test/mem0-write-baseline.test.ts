import { expect, it, vi } from "vitest";
import { runMem0WriteBaseline } from "../scripts/mem0-write-baseline.js";
import { buildMemoryBenchmark } from "../scripts/memory-benchmark.js";

const corpus = buildMemoryBenchmark();
const options = { candidateLimit: 2 };

type Candidate = Readonly<{ id: string; text: string }>;
function model() {
  return {
    extract: vi.fn((_messages: readonly string[]): unknown => []),
    embed: vi.fn((_text: string): readonly number[] => [1, 0]),
    classify: vi.fn((_fact: string, _candidates: readonly Candidate[]): unknown => ({
      operation: "NOOP",
    })),
  };
}

it("applies each operation in session order and preserves independent cutoff snapshots", async () => {
  const adapter = model();
  adapter.extract
    .mockReturnValueOnce(["Use PostgreSQL", "Use PostgreSQL"])
    .mockReturnValueOnce([])
    .mockReturnValueOnce(["Use SQLite"])
    .mockReturnValueOnce(["Remove the database decision"]);
  adapter.classify
    .mockReturnValueOnce({ operation: "ADD" })
    .mockReturnValueOnce({ operation: "NOOP" })
    .mockImplementationOnce((_fact, candidates) => ({
      operation: "UPDATE",
      targetId: candidates[0]?.id,
    }))
    .mockImplementationOnce((_fact, candidates) => ({
      operation: "DELETE",
      targetId: candidates[0]?.id,
    }));

  const report = await runMem0WriteBaseline(options, adapter);
  expect(report).toMatchObject({ datasetId: corpus.datasetId, candidateLimit: 2 });
  const database = report.projects[0]!;
  expect(database.projectId).toBe("database");
  const initial = { id: "memory-1", text: "Use PostgreSQL", sourceSessionId: "database-decision" };
  const updated = { id: "memory-1", text: "Use SQLite", sourceSessionId: "database-correction" };
  expect(database.sessions.map(({ memories }) => memories)).toEqual([
    [initial],
    [initial],
    [updated],
    [],
  ]);
  expect(
    database.sessions.map(({ decisions }) =>
      decisions.map(({ operation, memoryId }) => [operation, memoryId]),
    ),
  ).toEqual([
    [
      ["ADD", "memory-1"],
      ["NOOP", null],
    ],
    [],
    [["UPDATE", "memory-1"]],
    [["DELETE", "memory-1"]],
  ]);
  expect(adapter.classify.mock.calls).toEqual([
    ["Use PostgreSQL", []],
    ["Use PostgreSQL", [{ id: "memory-1", text: "Use PostgreSQL" }]],
    ["Use SQLite", [{ id: "memory-1", text: "Use PostgreSQL" }]],
    ["Remove the database decision", [{ id: "memory-1", text: "Use SQLite" }]],
  ]);
  const allSessions = corpus.projects.flatMap(({ sessions }) => sessions);
  expect(adapter.extract.mock.calls).toEqual(
    allSessions.map(({ messages }) => [messages.map(({ text }) => text)]),
  );
});

it("passes only the closest active memories to the classifier in stable cosine order", async () => {
  const adapter = model();
  adapter.extract.mockReturnValueOnce(["well aligned", "large magnitude", "tied", "query"]);
  adapter.embed
    .mockReturnValueOnce([8, 6])
    .mockReturnValueOnce([300, 400])
    .mockReturnValueOnce([8, 6])
    .mockReturnValueOnce([1, 0]);
  adapter.classify
    .mockReturnValueOnce({ operation: "ADD" })
    .mockReturnValueOnce({ operation: "ADD" })
    .mockReturnValueOnce({ operation: "ADD" });
  await runMem0WriteBaseline(options, adapter);
  expect(adapter.classify.mock.calls[3]).toEqual([
    "query",
    [
      { id: "memory-1", text: "well aligned" },
      { id: "memory-3", text: "tied" },
    ],
  ]);
});

it("rejects a target outside the retrieved candidates before applying the operation", async () => {
  const adapter = model();
  adapter.extract.mockReturnValueOnce(["first", "second", "query"]);
  adapter.classify
    .mockReturnValueOnce({ operation: "ADD" })
    .mockReturnValueOnce({ operation: "ADD" })
    .mockReturnValueOnce({ operation: "DELETE", targetId: "memory-2" });
  await expect(runMem0WriteBaseline({ candidateLimit: 1 }, adapter)).rejects.toThrow(
    "INVALID_MEM0_TARGET",
  );
  expect(adapter.extract).toHaveBeenCalledTimes(1);
  expect(adapter.classify.mock.calls[2]?.[1]).toEqual([{ id: "memory-1", text: "first" }]);
});

it("starts each project with an empty memory index", async () => {
  const adapter = model();
  adapter.extract.mockReturnValue(["a fact"]);
  adapter.classify.mockReturnValue({ operation: "ADD" });
  const report = await runMem0WriteBaseline(options, adapter);
  expect(report.projects).toHaveLength(20);
  expect(adapter.extract).toHaveBeenCalledTimes(80);
  expect(
    adapter.classify.mock.calls.filter(([, candidates]) => candidates.length === 0),
  ).toHaveLength(20);
  for (const project of report.projects) {
    expect(project.sessions.map(({ memories }) => memories.length)).toEqual([1, 2, 3, 4]);
  }
});

it.each([
  { operation: "MERGE", targetId: "memory-1" },
  { operation: "UPDATE" },
  { operation: "ADD", targetId: "memory-1" },
])("rejects malformed classifier results (%j)", async (decision) => {
  const adapter = model();
  adapter.extract.mockReturnValueOnce(["candidate"]);
  adapter.classify.mockReturnValueOnce(decision);
  await expect(runMem0WriteBaseline(options, adapter)).rejects.toThrow();
  expect(adapter.extract).toHaveBeenCalledTimes(1);
});

it("validates options and extracted facts before invoking downstream model methods", async () => {
  const adapter = model();
  await expect(runMem0WriteBaseline({ candidateLimit: 0 }, adapter)).rejects.toThrow();
  expect(adapter.extract).not.toHaveBeenCalled();

  adapter.extract.mockReturnValueOnce(["   "]);
  await expect(runMem0WriteBaseline(options, adapter)).rejects.toThrow();
  expect(adapter.embed).not.toHaveBeenCalled();
  expect(adapter.classify).not.toHaveBeenCalled();
});
