import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { compareMemoryRuns } from "../scripts/memory-run-comparison.js";
import { buildMemoryBenchmark } from "../scripts/memory-benchmark.js";

const methods = [
  "mnemic",
  "no-memory",
  "sliding-window",
  "vector-memory",
  "full-context",
  "mem0-style",
];
const benchmark = buildMemoryBenchmark();
const database = benchmark.projects[0]!;
const correction = database.questions.find(({ id }) => id.endsWith("after-correction"))!;
const historical = database.questions.find(({ id }) => id.endsWith("historical"))!;
const deleted = database.questions.find(({ id }) => id.endsWith("after-deletion"))!;

function input() {
  return {
    schemaVersion: 1,
    datasetId: benchmark.datasetId,
    generationModel: "offline-model-v1",
    seed: 12,
    runs: methods.map((method) => ({
      method,
      annotations: {
        schemaVersion: 1,
        writes: method === "mnemic" ? [{ id: "write-1", label: "relevant" }] : [],
        questions: [correction, historical, deleted].map(({ id, kind, gold }) => ({
          id,
          kind,
          expected: gold.expected,
          observed: gold.expected === "abstain" ? "abstain" : "correct",
          staleFactIds: [...gold.staleFactIds],
          recalledFactIds:
            method === "mem0-style" && id === correction.id ? ["database-initial"] : [],
        })),
      },
      totalTokens: method === "mnemic" ? "9007199254740993" : null,
      estimatedCost: method === "mnemic" ? { currency: "USD", amount: "0.010000000001" } : null,
    })),
  };
}

describe("memory run comparison", () => {
  it("scores all six methods in stable order on the same gold questions", () => {
    const data = input();
    data.runs.reverse();
    data.runs[0]!.annotations.questions.reverse();
    data.runs[0]!.annotations.questions[0]!.staleFactIds.reverse();
    data.runs[0]!.annotations.questions.find(({ id }) => id === correction.id)!.observed =
      "incorrect";
    const report = compareMemoryRuns(data);
    expect(report).toMatchObject({
      schemaVersion: 1,
      datasetId: benchmark.datasetId,
      generationModel: "offline-model-v1",
      seed: 12,
      questionIds: [correction.id, historical.id, deleted.id],
    });
    expect(report.rows.map(({ method }) => method)).toEqual(methods);
    expect(report.rows[0]).toEqual({
      method: "mnemic",
      totalTokens: "9007199254740993",
      estimatedCost: { currency: "USD", amount: "0.010000000001" },
      metrics: {
        writePrecision: { numerator: 1, denominator: 1, value: 1 },
        noiseRate: { numerator: 0, denominator: 1, value: 0 },
        conflictResolutionAccuracy: { numerator: 1, denominator: 1, value: 1 },
        temporalAccuracy: { numerator: 1, denominator: 1, value: 1 },
        staleRecallRate: { numerator: 0, denominator: 0, value: null },
        abstentionAccuracy: { numerator: 3, denominator: 3, value: 1 },
      },
    });
    expect(report.rows[5]).toMatchObject({
      method: "mem0-style",
      totalTokens: null,
      estimatedCost: null,
      metrics: {
        writePrecision: { numerator: 0, denominator: 0, value: null },
        conflictResolutionAccuracy: { numerator: 0, denominator: 1, value: 0 },
        staleRecallRate: { numerator: 1, denominator: 1, value: 1 },
      },
    });
  });

  it.each([
    ["an incomplete method roster", (data: ReturnType<typeof input>) => data.runs.pop()],
    [
      "a repeated method",
      (data: ReturnType<typeof input>) => {
        data.runs[1]!.method = "mnemic";
      },
    ],
    [
      "an unknown dataset",
      (data: ReturnType<typeof input>) => {
        data.datasetId = "other";
      },
    ],
    [
      "a missing question in one run",
      (data: ReturnType<typeof input>) => data.runs[0]!.annotations.questions.pop(),
    ],
    [
      "a different question set of equal size",
      (data: ReturnType<typeof input>) => {
        const other = database.questions.find(({ id }) => id.endsWith("before-correction"))!;
        data.runs[0]!.annotations.questions[0] = {
          id: other.id,
          kind: other.kind,
          expected: other.gold.expected,
          observed: "correct",
          staleFactIds: [...other.gold.staleFactIds],
          recalledFactIds: [],
        };
      },
    ],
    [
      "an empty shared question set",
      (data: ReturnType<typeof input>) => {
        for (const run of data.runs) {
          run.annotations.questions = [];
          run.annotations.writes = [{ id: "kept-write", label: "neutral" }];
        }
      },
    ],
    [
      "unknown questions in all runs",
      (data: ReturnType<typeof input>) => {
        for (const run of data.runs) run.annotations.questions[0]!.id = "unknown-question";
      },
    ],
    [
      "gold drift shared by all runs",
      (data: ReturnType<typeof input>) => {
        for (const run of data.runs)
          run.annotations.questions[0]!.staleFactIds = ["wrong-judgment"];
      },
    ],
    [
      "an invalid token total",
      (data: ReturnType<typeof input>) => {
        data.runs[0]!.totalTokens = "-1";
      },
    ],
  ])("rejects %s", (_label, mutate) => {
    const data = input();
    mutate(data);
    expect(() => compareMemoryRuns(data)).toThrow();
  });
});

describe("comparison command", () => {
  function execute(input: string) {
    return spawnSync(process.execPath, ["--import", "tsx", "scripts/compare-memory-runs.ts"], {
      cwd: fileURLToPath(new URL("..", import.meta.url)),
      input,
      encoding: "utf8",
      timeout: 10_000,
    });
  }

  it("writes a single JSON comparison report", () => {
    const result = execute(JSON.stringify(input()));
    expect(result.status).toBe(0);
    expect(result.stderr).toBe("");
    expect(JSON.parse(result.stdout).rows).toHaveLength(6);
  });

  it("rejects malformed input without echoing its contents", () => {
    const result = execute("private-input");
    expect(result.status).toBe(1);
    expect(result.stderr).toBe("INVALID_MEMORY_RUN_COMPARISON\n");
    expect(result.stdout).toBe("");
  });
});
