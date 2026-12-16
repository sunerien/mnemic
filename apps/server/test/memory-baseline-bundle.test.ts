import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { runMemoryBaselineSuite } from "../scripts/context-baselines.js";
import { buildMemoryBaselineBundle } from "../scripts/memory-baseline-bundle.js";
import { prepareMemoryBaselineReview } from "../scripts/memory-baseline-review.js";
import { compareMemoryRuns } from "../scripts/memory-run-comparison.js";
import { assessMemoryScale } from "../scripts/memory-scale-acceptance.js";

const before = "database-before-correction";
const after = "database-after-correction";
const usage = {
  totalTokens: "9007199254740993",
  estimatedCost: { currency: "USD", amount: "0.000000000123" },
};

async function fixture(inputTokenBudget = 5, questionIds = [before, after]) {
  const suite = await runMemoryBaselineSuite(
    {
      inputTokenBudget,
      questionIds,
      seed: 12,
      topK: 1,
      windowSessionCount: 1,
      candidateLimit: 2,
      generationModel: "offline-v1",
      embeddingModel: "vector-v1",
      mem0ExtractionModel: "extract-v1",
      mem0ClassificationModel: "classify-v1",
    },
    {
      answer: () => "PRIVATE ANSWER",
      countInputTokens: (messages) => messages.length,
      embed: () => [1, 0],
      extract: () => ["PRIVATE FACT"],
      classify: () => ({ operation: "ADD" }),
    },
  );
  const draft = prepareMemoryBaselineReview(suite);
  const review = {
    ...draft,
    rows: draft.rows.map((row) => ({
      ...row,
      annotation: row.annotation && {
        ...row.annotation,
        observed: row.baseline === "no-memory" ? "abstain" : "correct",
        recalledFactIds: row.baseline === "vector-memory" ? ["database-initial"] : [],
      },
    })),
    mem0Writes: draft.mem0Writes.map((write, i) => ({
      ...write,
      label: i === 0 ? "relevant" : "noise",
    })),
  };
  const mnemic = {
    datasetId: "mnemic-synthetic-v1",
    seed: 12,
    generationModel: "offline-v1",
    annotations: {
      schemaVersion: 1,
      writes: [{ id: "decision", label: "neutral" }],
      questions: questionIds.map((id) => ({
        id,
        kind: "conflict",
        expected: "answer",
        observed: "correct",
        staleFactIds: id === after ? ["database-initial"] : [],
        recalledFactIds: [],
      })),
    },
  };
  return { suite, review, mnemic, usage: { "vector-memory": usage } };
}

it("bundles the graded suite without copying private text or guessing usage and write scores", async () => {
  const data = await fixture();
  const bundle = buildMemoryBaselineBundle(data);
  expect(bundle.runs.map(({ method }) => method)).toEqual([
    "mnemic",
    "no-memory",
    "sliding-window",
    "vector-memory",
    "full-context",
    "mem0-style",
  ]);
  expect(bundle.runs[0]).toMatchObject({
    annotations: data.mnemic.annotations,
    totalTokens: null,
    estimatedCost: null,
  });
  expect(bundle.runs[3]).toMatchObject(usage);
  for (const run of bundle.runs.slice(1, 5)) expect(run.annotations.writes).toEqual([]);
  expect(bundle.runs[5]!.annotations.writes).toEqual([
    { id: "database-decision-write-1", label: "relevant" },
    { id: "database-proposal-write-1", label: "noise" },
    { id: "database-correction-write-1", label: "noise" },
  ]);
  expect(JSON.stringify(bundle)).not.toContain("PRIVATE");
  const report = compareMemoryRuns(bundle);
  expect(report.rows[1]!.metrics.abstentionAccuracy.value).toBe(0);
  expect(report.rows[3]!.metrics.staleRecallRate).toEqual({
    numerator: 1,
    denominator: 2,
    value: 0.5,
  });
  expect(report.rows[5]!.metrics.noiseRate.value).toBe(2 / 3);
  expect(assessMemoryScale(bundle)).toMatchObject({ regime: "fits", status: "insufficient-data" });
});

it.each([
  [[before, after], "mixed"],
  [[after], "overflows"],
] as const)("keeps the full-context overflow cohort for %j", async (ids, regime) => {
  const { suite, review, mnemic } = await fixture(4, [...ids]);
  const bundle = buildMemoryBaselineBundle({ suite, review, mnemic });
  const comparison = compareMemoryRuns(bundle);
  expect(comparison.questionIds).toEqual(ids.filter((id) => id !== after));
  expect(comparison.fullContextOverflow?.questionIds).toEqual([after]);
  expect(comparison.fullContextOverflow?.rows).toHaveLength(5);
  expect(bundle.runs.every((run) => run.totalTokens === null && run.estimatedCost === null)).toBe(
    true,
  );
  expect(assessMemoryScale(bundle).regime).toBe(regime);
});

it("does not silently drop a question that overflowed outside full context", async () => {
  const data = await fixture(2);
  expect(() => buildMemoryBaselineBundle(data)).toThrow();
});

type Input = Awaited<ReturnType<typeof fixture>>;
it.each<[string, (data: Input) => void]>([
  [
    "incomplete observed label",
    (d) => Object.assign(d.review.rows[0]!.annotation!, { observed: null }),
  ],
  [
    "missing fact mapping",
    (d) => Object.assign(d.review.rows[0]!.annotation!, { recalledFactIds: null }),
  ],
  [
    "facts without delivered memory",
    (d) => d.review.rows[0]!.annotation!.recalledFactIds.push("database-initial"),
  ],
  ["incomplete write label", (d) => Object.assign(d.review.mem0Writes[0]!, { label: null })],
  ["removed write", (d) => d.review.mem0Writes.pop()],
  ["relabeled write identity", (d) => (d.review.mem0Writes[0]!.id = "different")],
  ["changed write text", (d) => (d.review.mem0Writes[0]!.fact = "different")],
  ["changed answer", (d) => Object.assign(d.review.rows[0]!, { answer: "different" })],
  ["changed source", (d) => d.review.rows[2]!.sourceSessions.pop()],
  ["different annotation target", (d) => (d.review.rows[0]!.annotation!.id = after)],
  [
    "wrong gold",
    (d) => Object.assign(d.review.rows[0]!.annotation!, { staleFactIds: ["database-initial"] }),
  ],
  ["missing row", (d) => d.review.rows.pop()],
  ["invalid suite", (d) => d.suite.rows.pop()],
  ["model mismatch", (d) => (d.mnemic.generationModel = "other")],
  ["seed mismatch", (d) => d.mnemic.seed++],
  ["dataset mismatch", (d) => (d.mnemic.datasetId = "other")],
  ["missing Mnemic question", (d) => d.mnemic.annotations.questions.pop()],
  ["wrong Mnemic gold", (d) => (d.mnemic.annotations.questions[0]!.kind = "general")],
  ["unknown usage method", (d) => Object.assign(d.usage, { unknown: usage })],
  [
    "rounded cost",
    (d) =>
      (d.usage["vector-memory"] = { ...usage, estimatedCost: { currency: "USD", amount: "0.2" } }),
  ],
])("rejects %s", async (_reason, mutate) => {
  const data = structuredClone(await fixture());
  mutate(data);
  expect(() => buildMemoryBaselineBundle(data)).toThrow();
});

it("rejects a grade added to an overflow row", async () => {
  const data = await fixture(4);
  data.review.rows.find((row) => row.status === "context-overflow")!.annotation =
    data.review.rows[0]!.annotation;
  expect(() => buildMemoryBaselineBundle(data)).toThrow();
});

it("accepts JSON on stdin and emits only a fixed error on incomplete review", async () => {
  function run(input: unknown) {
    return spawnSync(process.execPath, ["--import", "tsx", "scripts/bundle-memory-baselines.ts"], {
      cwd: fileURLToPath(new URL("..", import.meta.url)),
      input: JSON.stringify(input),
      encoding: "utf8",
    });
  }
  const data = await fixture();
  const ok = run(data);
  expect(ok.status).toBe(0);
  expect(compareMemoryRuns(JSON.parse(ok.stdout)).questionIds).toEqual([before, after]);
  const bad = run({ ...data, review: prepareMemoryBaselineReview(data.suite) });
  expect(bad.status).toBe(1);
  expect(bad.stdout).toBe("");
  expect(bad.stderr).toBe("INVALID_MEMORY_BASELINE_BUNDLE\n");
});
