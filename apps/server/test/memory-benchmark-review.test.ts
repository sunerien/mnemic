import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { DEFAULT_FEATURE_FLAGS } from "@mnemic/shared/flags";
import { expect, it } from "vitest";
import { runMemoryBaselineSuite } from "../scripts/context-baselines.js";
import { prepareMemoryBenchmarkReview } from "../scripts/memory-benchmark-review.js";

const before = "database-before-correction";
const after = "database-after-correction";

async function fixture(budget = 5, questionIds = [before, after]) {
  const shared = {
    generationModel: "answer",
    embeddingModel: "embed",
    inputTokenBudget: budget,
    seed: 12,
  };
  const suite = await runMemoryBaselineSuite(
    {
      ...shared,
      questionIds,
      windowSessionCount: 1,
      topK: 1,
      candidateLimit: 2,
      mem0ExtractionModel: "mem0-extract",
      mem0ClassificationModel: "classify",
    },
    {
      answer: () => "PRIVATE BASELINE",
      countInputTokens: (messages) => messages.length,
      embed: () => [1, 0],
      extract: () => ["PRIVATE FACT"],
      classify: () => ({ operation: "ADD" }),
    },
  );
  const projectId = randomUUID();
  const mnemic = {
    ...shared,
    schemaVersion: 1,
    datasetId: suite.datasetId,
    method: "mnemic",
    extractionModel: "extract",
    mnemicFlagsSnapshot: { schema_version: 1, revision: 4, flags: { ...DEFAULT_FEATURE_FLAGS } },
    rows: questionIds.map((questionId, i) => ({
      projectId,
      questionId,
      traceId: randomUUID(),
      untilSessionId: i === 0 ? "database-proposal" : "database-correction",
      beliefVersionIds: [randomUUID()],
      sourceEvidenceIds: [i === 0 ? "database-decision-message" : "database-correction-message"],
      retrievalAbstained: false,
      status: "answered",
      inputTokens: 4,
      answer: "PRIVATE MNEMIC",
    })),
  };
  return { suite, mnemic, modelCallBudget: { limit: 60, used: 33 } };
}

function command(script: string, input: unknown) {
  return spawnSync(process.execPath, ["--import", "tsx", "scripts/" + script + ".ts"], {
    cwd: fileURLToPath(new URL("..", import.meta.url)),
    input: JSON.stringify(input),
    encoding: "utf8",
  });
}

it("aligns visible messages with ranked versions and keeps outcomes ungraded", async () => {
  const run = await fixture();
  const second = run.mnemic.rows[1]!;
  second.beliefVersionIds.push(randomUUID());
  second.sourceEvidenceIds.push("database-correction-message");
  const draft = prepareMemoryBenchmarkReview(run);
  expect(draft.modelCallBudget).toEqual(run.modelCallBudget);
  expect(draft.suite.rows).toHaveLength(10);
  expect(draft.mnemic.writes).toBeNull();
  expect(draft.mnemic.rows[0]).toMatchObject({
    ...run.mnemic.rows[0],
    referenceAnswer: "PostgreSQL",
    sourceMessages: [
      { id: "database-decision-message", text: expect.stringContaining("PostgreSQL") },
    ],
  });
  expect(draft.mnemic.rows[1]).toMatchObject({
    ...second,
    referenceAnswer: "SQLite",
    sourceMessages: [{ id: "database-correction-message" }, { id: "database-correction-message" }],
    annotation: {
      id: after,
      kind: "conflict",
      expected: "answer",
      staleFactIds: ["database-initial"],
      observed: null,
      recalledFactIds: null,
    },
  });
});

it("retains planned sources on overflow and keeps retrieval abstention separate from grading", async () => {
  const run = await fixture();
  const first = run.mnemic.rows[0]!;
  Object.assign(first, { inputTokens: 6, status: "context-overflow" });
  Reflect.deleteProperty(first, "answer");
  Object.assign(run.mnemic.rows[1]!, {
    beliefVersionIds: [],
    sourceEvidenceIds: [],
    retrievalAbstained: true,
  });
  const { mnemic } = prepareMemoryBenchmarkReview(run);
  expect(mnemic.rows[0]).toMatchObject({
    annotation: null,
    sourceMessages: [{ id: "database-decision-message" }],
  });
  expect(mnemic.rows[1]).toMatchObject({ annotation: { observed: null }, sourceMessages: [] });
});

type Run = Awaited<ReturnType<typeof fixture>>;
it.each<[string, (r: Run) => void]>([
  ["dataset", (r) => (r.mnemic.datasetId = "other")],
  ["seed", (r) => r.mnemic.seed++],
  ["generator", (r) => (r.mnemic.generationModel = "other")],
  ["embedding", (r) => (r.mnemic.embeddingModel = "other")],
  ["token budget", (r) => r.mnemic.inputTokenBudget++],
  ["call limit", (r) => (r.modelCallBudget.used = 61)],
  ["reinforcement", (r) => (r.mnemic.mnemicFlagsSnapshot.flags.read_time_reinforcement = true)],
  ["unavailable replay", (r) => (r.mnemic.mnemicFlagsSnapshot.flags.read_time_resolution = true)],
  ["unavailable decay", (r) => (r.mnemic.mnemicFlagsSnapshot.flags.decay = true)],
  ["unavailable reranker", (r) => (r.mnemic.mnemicFlagsSnapshot.flags.reranker = true)],
  ["incomplete baseline", (r) => r.suite.rows.pop()],
  ["missing question", (r) => r.mnemic.rows.pop()],
  ["changed order", (r) => r.mnemic.rows.reverse()],
  ["cutoff", (r) => (r.mnemic.rows[0]!.untilSessionId = "database-correction")],
  ["project change", (r) => (r.mnemic.rows[1]!.projectId = randomUUID())],
  ["trace reuse", (r) => (r.mnemic.rows[1]!.traceId = r.mnemic.rows[0]!.traceId)],
  [
    "future evidence",
    (r) => (r.mnemic.rows[0]!.sourceEvidenceIds = ["database-correction-message"]),
  ],
  [
    "foreign evidence",
    (r) => (r.mnemic.rows[0]!.sourceEvidenceIds = ["package-manager-decision-message"]),
  ],
  ["missing version", (r) => (r.mnemic.rows[0]!.beliefVersionIds = [])],
  [
    "duplicate version",
    (r) => {
      const row = r.mnemic.rows[0]!;
      Object.assign(row, {
        beliefVersionIds: [row.beliefVersionIds[0], row.beliefVersionIds[0]!.toUpperCase()],
      });
      row.sourceEvidenceIds.push(row.sourceEvidenceIds[0]!);
    },
  ],
  [
    "changed version source",
    (r) => (r.mnemic.rows[1]!.beliefVersionIds = r.mnemic.rows[0]!.beliefVersionIds),
  ],
  ["false abstention", (r) => (r.mnemic.rows[0]!.retrievalAbstained = true)],
  ["over-budget answer", (r) => (r.mnemic.rows[0]!.inputTokens = 6)],
  ["missing answer", (r) => Reflect.deleteProperty(r.mnemic.rows[0]!, "answer")],
  ["unknown field", (r) => Object.assign(r.mnemic, { prompt: "private" })],
])("rejects invalid six-method output: %s", async (_, mutate) => {
  const run = await fixture();
  mutate(run);
  expect(() => prepareMemoryBenchmarkReview(run)).toThrow();
});

it("keeps separate synthetic projects in separate physical projects", async () => {
  const run = await fixture(5, [before, "package-manager-before-correction"]);
  const row = run.mnemic.rows[1]!;
  row.untilSessionId = "package-manager-proposal";
  row.sourceEvidenceIds = ["package-manager-decision-message"];
  expect(() => prepareMemoryBenchmarkReview(run)).toThrow("REUSED_BENCHMARK_PROJECT");
  row.projectId = randomUUID();
  expect(prepareMemoryBenchmarkReview(run).mnemic.rows[1]?.referenceAnswer).toBe("npm");
});

it("reads the combined run from stdin and reports invalid sources without echoing answers", async () => {
  const run = await fixture();
  const ok = command("prepare-memory-benchmark-review", run);
  expect(ok.status).toBe(0);
  expect(JSON.parse(ok.stdout)).toEqual(prepareMemoryBenchmarkReview(run));
  run.mnemic.rows[0]!.sourceEvidenceIds = ["PRIVATE"];
  const bad = command("prepare-memory-benchmark-review", run);
  expect(bad.status).toBe(1);
  expect(bad.stdout).toBe("");
  expect(bad.stderr).toBe("INVALID_MEMORY_BENCHMARK_REVIEW\n");
});
