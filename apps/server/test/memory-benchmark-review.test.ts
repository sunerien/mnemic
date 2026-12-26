import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { DEFAULT_FEATURE_FLAGS } from "@mnemic/shared/flags";
import { describe, expect, it } from "vitest";
import { tokenCounter } from "./fixtures/budget-tokenizer.js";
import { runMemoryBaselineSuite } from "../scripts/context-baselines.js";
import {
  compareMemoryBenchmarkAblation,
  compareMemoryBenchmarkMatrix,
} from "../scripts/memory-benchmark-ablation.js";
import { compareMemoryRuns, comparisonMethods } from "../scripts/memory-run-comparison.js";
import { assessMemoryScale } from "../scripts/memory-scale-acceptance.js";
import {
  buildMemoryBenchmarkBundle,
  buildMemoryBenchmarkReport,
  prepareMemoryBenchmarkReview,
} from "../scripts/memory-benchmark-review.js";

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
  return rawCommand(script, JSON.stringify(input));
}

function rawCommand(script: string, input: string | Buffer, args: string[] = []) {
  return spawnSync(process.execPath, ["--import", "tsx", "scripts/" + script + ".ts", ...args], {
    cwd: fileURLToPath(new URL("..", import.meta.url)),
    input,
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

async function replayFixture() {
  const run = await fixture();
  const anchorVersionId = run.mnemic.rows[0]!.beliefVersionIds[0]!;
  const rows = run.mnemic.rows.map((row) => ({
    ...row,
    beliefVersionIds: [anchorVersionId],
    sourceEvidenceIds: ["database-decision-message"],
    replay: [
      { anchorVersionId, observationId: randomUUID(), sourceEvidenceId: row.sourceEvidenceIds[0]! },
    ],
  }));
  run.mnemic.mnemicFlagsSnapshot.flags.read_time_resolution = true;
  return { ...run, mnemic: { ...run.mnemic, resolutionProfile: "rrf-v1", rows } };
}

type ReplayRun = Awaited<ReturnType<typeof replayFixture>>;
it.each<[string, (run: ReplayRun) => void]>([
  ["missing profile", (r) => Reflect.deleteProperty(r.mnemic, "resolutionProfile")],
  ["decay without policy", (r) => (r.mnemic.mnemicFlagsSnapshot.flags.decay = true)],
  ["policy without decay", (r) => Object.assign(r.mnemic, { decayProfile: "idle-30d-v1" })],
  [
    "unknown policy",
    (r) => {
      r.mnemic.mnemicFlagsSnapshot.flags.decay = true;
      Object.assign(r.mnemic, { decayProfile: "other" });
    },
  ],
  ["unknown profile", (r) => (r.mnemic.resolutionProfile = "other")],
  ["missing replay", (r) => Reflect.deleteProperty(r.mnemic.rows[1]!, "replay")],
  ["disabled replay", (r) => (r.mnemic.mnemicFlagsSnapshot.flags.read_time_resolution = false)],
  [
    "active reinforcement",
    (r) => (r.mnemic.mnemicFlagsSnapshot.flags.read_time_reinforcement = true),
  ],
  ["unknown anchor", (r) => (r.mnemic.rows[1]!.replay[0]!.anchorVersionId = randomUUID())],
  ["duplicate projection", (r) => r.mnemic.rows[1]!.replay.push(r.mnemic.rows[1]!.replay[0]!)],
  [
    "future source",
    (r) => (r.mnemic.rows[0]!.replay[0]!.sourceEvidenceId = "database-correction-message"),
  ],
  [
    "source preceding first anchor",
    (r) => {
      const row = r.mnemic.rows[1]!;
      const anchorVersionId = randomUUID();
      row.beliefVersionIds = [anchorVersionId];
      row.sourceEvidenceIds = ["database-correction-message"];
      row.replay = [
        {
          anchorVersionId,
          observationId: randomUUID(),
          sourceEvidenceId: "database-decision-message",
        },
      ];
    },
  ],
  [
    "two observations for the same evidence and anchor",
    (r) => {
      r.mnemic.rows[1]!.replay[0]!.sourceEvidenceId = "database-decision-message";
    },
  ],
  [
    "observation assigned two messages",
    (r) =>
      (r.mnemic.rows[1]!.replay[0]!.observationId = r.mnemic.rows[0]!.replay[0]!.observationId),
  ],
  ["extra value", (r) => Object.assign(r.mnemic.rows[0]!.replay[0]!, { value: "fake" })],
  [
    "one observation mapped to different anchors",
    (r) => {
      const row = r.mnemic.rows[1]!;
      const anchorVersionId = randomUUID();
      row.beliefVersionIds = [anchorVersionId];
      row.replay = [{ ...r.mnemic.rows[0]!.replay[0]!, anchorVersionId }];
    },
  ],
  [
    "reversed ranks",
    (r) => {
      const row = r.mnemic.rows[1]!;
      const anchorVersionId = randomUUID();
      row.beliefVersionIds.push(anchorVersionId);
      row.sourceEvidenceIds.push("database-correction-message");
      row.replay.unshift({
        anchorVersionId,
        observationId: randomUUID(),
        sourceEvidenceId: "database-correction-message",
      });
    },
  ],
  [
    "too many anchors for the profile",
    (r) => {
      const row = r.mnemic.rows[1]!;
      for (let i = 0; i < 5; i++) {
        row.beliefVersionIds.push(randomUUID());
        row.sourceEvidenceIds.push("database-correction-message");
      }
    },
  ],
])("rejects inconsistent replay provenance: %s", async (_, mutate) => {
  const run = await replayFixture();
  expect(prepareMemoryBenchmarkReview(run).mnemic.rows[1]!.sourceMessages[0]!.id).toBe(
    "database-correction-message",
  );
  mutate(run);
  expect(() => prepareMemoryBenchmarkReview(run)).toThrow();
});

async function resolutionPair() {
  const control = await graded();
  const run = await replayFixture();
  const draft = prepareMemoryBenchmarkReview(run);
  const variant = {
    run,
    review: {
      ...draft,
      suite: control.review.suite,
      mnemic: {
        ...draft.mnemic,
        writes: control.review.mnemic.writes,
        rows: draft.mnemic.rows.map((row, i) => ({
          ...row,
          annotation: control.review.mnemic.rows[i]!.annotation,
        })),
      },
    },
  };
  return { control, variant };
}

it("pairs only matching resolution retrieval profiles and checks replay grades against original sources", async () => {
  const { control, variant } = await resolutionPair();
  expect(() => compareMemoryBenchmarkAblation({ control, variant })).toThrow(
    "MISMATCHED_BENCHMARK_SETTINGS",
  );
  for (const side of [control.run, control.review])
    Object.assign(side.mnemic, { resolutionProfile: "rrf-v1" });
  const result = command("compare-memory-benchmark-ablation", { control, variant });
  expect(result.status).toBe(0);
  expect(JSON.parse(result.stdout).flag).toBe("read_time_resolution");
  variant.review.mnemic.rows[1]!.sourceMessages = [];
  expect(() => compareMemoryBenchmarkAblation({ control, variant })).toThrow(
    "BENCHMARK_REVIEW_MISMATCH",
  );
});

type Run = Awaited<ReturnType<typeof fixture>>;
it.each<[string, (r: Run) => void]>([
  ["dataset", (r) => (r.mnemic.datasetId = "other")],
  ["seed", (r) => r.mnemic.seed++],
  ["generator", (r) => (r.mnemic.generationModel = "other")],
  ["embedding", (r) => (r.mnemic.embeddingModel = "other")],
  ["token budget", (r) => r.mnemic.inputTokenBudget++],
  ["call limit", (r) => (r.modelCallBudget.used = 61)],
  [
    "non-boolean reinforcement",
    (r) => Object.assign(r.mnemic.mnemicFlagsSnapshot.flags, { read_time_reinforcement: "true" }),
  ],
  ["unavailable replay", (r) => (r.mnemic.mnemicFlagsSnapshot.flags.read_time_resolution = true)],
  ["unavailable decay", (r) => (r.mnemic.mnemicFlagsSnapshot.flags.decay = true)],
  [
    "decay outside RRF",
    (r) => {
      r.mnemic.mnemicFlagsSnapshot.flags.decay = true;
      Object.assign(r.mnemic, { decayProfile: "idle-30d-v1" });
    },
  ],
  ["missing reranker profile", (r) => (r.mnemic.mnemicFlagsSnapshot.flags.reranker = true)],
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

async function graded(budget = 5, ids = [before, after]) {
  return gradeRun(await fixture(budget, ids));
}

it("rejects an inconsistent intermediate Mem0 snapshot even with matching grades", async () => {
  const data = await graded();
  data.run.suite.writeReplay[0]!.sessions[1]!.memories.pop();
  expect(() => buildMemoryBenchmarkReport(data)).toThrow("INVALID_BASELINE_SNAPSHOT");
});

function gradeRun(run: Awaited<ReturnType<typeof fixture>>) {
  const draft = prepareMemoryBenchmarkReview(run);
  const review = {
    ...draft,
    mnemic: {
      ...draft.mnemic,
      writes: [
        { id: "write-1", label: "relevant" },
        { id: "write-2", label: "noise" },
      ],
      rows: draft.mnemic.rows.map((row, i) => ({
        ...row,
        annotation: {
          ...row.annotation,
          observed: i === 0 ? "correct" : "incorrect",
          recalledFactIds: ["database-initial"],
        },
      })),
    },
    suite: {
      ...draft.suite,
      rows: draft.suite.rows.map((row) => ({
        ...row,
        annotation: row.annotation && {
          ...row.annotation,
          observed: "abstain",
          recalledFactIds: [],
        },
      })),
      mem0Writes: draft.suite.mem0Writes.map((write) => ({ ...write, label: "neutral" })),
    },
  };
  const usage = {
    mnemic: {
      totalTokens: "9007199254740993",
      estimatedCost: { currency: "USD", amount: "0.000000000123" },
    },
  };
  return { run, review, usage };
}

it("scores only reviewed fields with exact measured usage and no answer or evidence text", async () => {
  const data = await graded();
  const bundle = buildMemoryBenchmarkBundle(data);
  const report = compareMemoryRuns(bundle);
  expect(report.rows).toHaveLength(6);
  expect(report.rows.find((row) => row.method === "mnemic")).toMatchObject({
    ...data.usage.mnemic,
    metrics: {
      writePrecision: { numerator: 1, denominator: 2 },
      noiseRate: { value: 0.5 },
      conflictResolutionAccuracy: { value: 0.5 },
      staleRecallRate: { numerator: 1, denominator: 2 },
    },
  });
  expect(report.rows.find((row) => row.method === "mem0-style")).toMatchObject({
    totalTokens: null,
    estimatedCost: null,
    metrics: { writePrecision: { denominator: 3 } },
  });
  expect(JSON.stringify(bundle)).not.toMatch(/PRIVATE|PostgreSQL|SQLite|traceId/);
  expect(() => assessMemoryScale(bundle)).not.toThrow();
});

it("preserves post-deletion context exposure in the combined report even when the answer abstains", async () => {
  const deletion = "database-after-deletion";
  const run = await fixture(20, [before, deletion]);
  run.mnemic.rows[1]!.untilSessionId = "database-deletion";
  const data = gradeRun(run);
  data.review.mnemic.rows[1]!.annotation.observed = "abstain";
  data.review.mnemic.rows[1]!.annotation.recalledFactIds = ["database-replacement"];
  const result = command("report-memory-benchmark", data);
  expect(result.status).toBe(0);
  const rows = JSON.parse(result.stdout).comparison.postDeletion;
  expect(rows).toHaveLength(6);
  expect(rows[0]).toMatchObject({ method: "mnemic", abstainedWithStaleIds: [deletion] });
  expect(rows[1]).toMatchObject({ method: "no-memory", abstainedWithoutStaleIds: [deletion] });
  expect(result.stdout).not.toMatch(/PRIVATE|database-replacement|traceId/);
});

it("reports all six methods and the scale decision from the same reviewed submission", async () => {
  const data = await graded();
  toggle(data, "retrieval_entity");
  const report = buildMemoryBenchmarkReport(data);
  const bundle = buildMemoryBenchmarkBundle(data);
  expect(report).toEqual({
    schemaVersion: 1,
    settings: {
      schemaVersion: 1,
      datasetId: data.run.mnemic.datasetId,
      questionIds: [before, after],
      generationModel: "answer",
      embeddingModel: "embed",
      extractionModel: "extract",
      mem0ExtractionModel: "mem0-extract",
      mem0ClassificationModel: "classify",
      inputTokenBudget: 5,
      windowSessionCount: 1,
      candidateLimit: 2,
      topK: 1,
      seed: 12,
      modelCallLimit: 60,
    },
    flagsSnapshot: data.run.mnemic.mnemicFlagsSnapshot,
    callsUsed: 33,
    metering: null,
    comparison: compareMemoryRuns(bundle),
    scale: assessMemoryScale(bundle),
  });
  expect(report.comparison.rows.map((row) => row.method)).toEqual([
    "mnemic",
    "no-memory",
    "sliding-window",
    "vector-memory",
    "full-context",
    "mem0-style",
  ]);
  expect(report.comparison.rows[0]).toMatchObject({
    totalTokens: "9007199254740993",
    estimatedCost: { currency: "USD", amount: "0.000000000123" },
    metrics: { writePrecision: { numerator: 1, denominator: 2 }, staleRecallRate: { value: 0.5 } },
  });
  expect(report.scale.quality?.methodDiagnostics[0]?.missedConflictIds).toEqual([after]);
  expect(report.scale.status).toBe("insufficient-data");
  expect(JSON.stringify(report)).not.toMatch(
    /PRIVATE|PostgreSQL|SQLite|traceId|projectId|sourceMessages|write-1|beliefVersionIds|recalledFactIds/,
  );
});

it("preserves the whole selection and the distinct comparison cohorts for mixed overflow", async () => {
  const data = await graded(4);
  const report = buildMemoryBenchmarkReport(data);
  expect(report.settings.questionIds).toEqual([before, after]);
  expect(report.comparison.questionIds).toEqual([before]);
  expect(report.comparison.fullContextOverflow?.questionIds).toEqual([after]);
  expect(report.comparison.fullContextOverflow?.rows).toHaveLength(5);
  expect(report.comparison.correctionPairs[0]!.bothCorrectRate.value).toBeNull();
  expect(report.comparison.fullContextOverflow?.correctionPairs[0]).toMatchObject({
    method: "mnemic",
    beforeOnlyCorrectIds: [after],
    staleAfterIds: [after],
    bothCorrectRate: { numerator: 0, denominator: 1, value: 0 },
  });
  expect(report.scale).toMatchObject({
    regime: "mixed",
    status: "insufficient-data",
    quality: null,
    tokens: null,
  });
});

it("distinguishes uncapped calls and missing usage from measured zeros", async () => {
  const { run, review } = await graded();
  for (const side of [run, review]) Reflect.deleteProperty(side, "modelCallBudget");
  const report = buildMemoryBenchmarkReport({ run, review });
  expect(report.settings.modelCallLimit).toBeNull();
  expect(report.callsUsed).toBeNull();
  expect(
    report.comparison.rows.every((row) => row.totalTokens === null && row.estimatedCost === null),
  ).toBe(true);
  const zero = { totalTokens: "0", estimatedCost: { currency: "USD", amount: "0.000000000000" } };
  expect(
    buildMemoryBenchmarkReport({ run, review, usage: { mnemic: zero } }).comparison.rows[0],
  ).toMatchObject(zero);
});

it("records the resolution profile without emitting the replay sources", async () => {
  const { variant } = await resolutionPair();
  const report = buildMemoryBenchmarkReport(variant);
  expect(report.settings.resolutionProfile).toBe("rrf-v1");
  expect(report.flagsSnapshot.flags.read_time_resolution).toBe(true);
  expect(JSON.stringify(report)).not.toMatch(
    /observationId|anchorVersionId|sourceEvidenceId|PRIVATE/,
  );
});

it("checks the original run, reviewed answers and usage before reporting", async () => {
  const data = await graded();
  expect(buildMemoryBenchmarkReport(data).scale.regime).toBe("fits");
  expect(() => buildMemoryBenchmarkReport({ ...data, scale: { status: "pass" } })).toThrow();
  expect(() =>
    buildMemoryBenchmarkReport({
      ...data,
      usage: { mnemic: { ...data.usage.mnemic, totalTokens: "-1" } },
    }),
  ).toThrow();
  expect(() =>
    buildMemoryBenchmarkReport({ ...data, review: prepareMemoryBenchmarkReview(data.run) }),
  ).toThrow();
  data.review.mnemic.rows[0]!.sourceMessages = [];
  expect(() => buildMemoryBenchmarkReport(data)).toThrow("BENCHMARK_REVIEW_MISMATCH");
});

async function measuredSubmission() {
  const { run, review } = await graded();
  const usage = Object.fromEntries(
    comparisonMethods.map((method) => [method, { totalTokens: null, estimatedCost: null }]),
  );
  return { run, review, usage, pricingRevision: null, sdkCoverage: "incomplete" };
}

it("keeps reported SDK coverage distinct from missing prices or token counts", async () => {
  const data = await measuredSubmission();
  expect(buildMemoryBenchmarkReport(data).metering).toEqual({
    pricingRevision: null,
    sdkCoverage: "incomplete",
  });
  const priced = { ...data, sdkCoverage: "complete", pricingRevision: "a".repeat(64) };
  const report = buildMemoryBenchmarkReport(priced);
  expect(report).not.toHaveProperty("mnemicUsageBreakdown");
  expect(report.metering).toEqual({
    pricingRevision: priced.pricingRevision,
    sdkCoverage: "complete",
  });
  expect(report.comparison.rows[0]?.estimatedCost).toBeNull();
  expect(report.scale.tokens?.status).toBe("insufficient-data");
  expect(() => buildMemoryBenchmarkBundle(priced)).toThrow();
});

async function itemizedSubmission() {
  const data = await measuredSubmission();
  const usd = (amount: string) => ({ currency: "USD", amount });
  return {
    ...data,
    pricingRevision: "a".repeat(64),
    sdkCoverage: "complete",
    usage: {
      ...data.usage,
      mnemic: { totalTokens: "9007199254740995", estimatedCost: usd("1.000000000000") },
    },
    mnemicUsageBreakdown: {
      answers: { calls: 2, totalTokens: "9007199254740993", estimatedCost: usd("0.999999999999") },
      memory: { calls: 5, totalTokens: "2", estimatedCost: usd("0.000000000001") },
    },
  };
}

it("reconciles exact stage totals without changing the token threshold or comparison", async () => {
  const data = await itemizedSubmission();
  const { mnemicUsageBreakdown, ...legacy } = data;
  expect(buildMemoryBenchmarkReport(data)).toEqual({
    ...buildMemoryBenchmarkReport(legacy),
    mnemicUsageBreakdown,
  });
  mnemicUsageBreakdown.answers.estimatedCost.currency = "EUR";
  Object.assign(data.usage.mnemic, { estimatedCost: null });
  Object.assign(mnemicUsageBreakdown.memory, { totalTokens: null });
  Object.assign(data.usage.mnemic, { totalTokens: null });
  expect(buildMemoryBenchmarkReport(data).mnemicUsageBreakdown).toEqual(mnemicUsageBreakdown);
});

it.each([
  // Full context, answers, memory, answer excess, memory allowance, memory excess, unused.
  ["101", "51", "8", "1", "0", "8", "0"],
  ["101", "50", "1", "0", "0", "1", "0"],
  ["101", "42", "9", "0", "8", "1", "0"],
  ["101", "42", "8", "0", "8", "0", "0"],
  ["101", "0", "0", "0", "50", "0", "50"],
  ["1", "1", "0", "1", "0", "0", "0"],
  ["18014398509481987", "9007199254740992", "2", "0", "1", "1", "0"],
] as const)(
  "explains the %s-token baseline with %s answer and %s memory tokens",
  async (
    full,
    answer,
    memory,
    answerExcessTokens,
    memoryAllowanceTokens,
    memoryExcessTokens,
    unusedTokens,
  ) => {
    const data = await itemizedSubmission();
    const { mnemicUsageBreakdown, ...legacy } = data;
    Object.assign(data.usage, { "full-context": { totalTokens: full, estimatedCost: null } });
    data.usage.mnemic.totalTokens = String(BigInt(answer) + BigInt(memory));
    mnemicUsageBreakdown.answers.totalTokens = answer;
    mnemicUsageBreakdown.memory.totalTokens = memory;
    const original = buildMemoryBenchmarkReport(legacy).scale;
    expect(original.tokens).not.toHaveProperty("stageDiagnostics");
    const report = buildMemoryBenchmarkReport(data);
    expect(report.scale).toEqual({
      ...original,
      tokens: {
        ...original.tokens,
        stageDiagnostics: {
          answerExcessTokens,
          memoryAllowanceTokens,
          memoryExcessTokens,
          unusedTokens,
        },
      },
    });
    expect(report.scale.tokens?.excessTokens).toBe(
      String(BigInt(answerExcessTokens) + BigInt(memoryExcessTokens)),
    );
  },
);

it("keeps token diagnostics independent of price coverage", async () => {
  const data = await itemizedSubmission();
  Object.assign(data.usage, {
    "full-context": { totalTokens: "18014398509482001", estimatedCost: null },
  });
  Object.assign(data.usage.mnemic, { estimatedCost: null });
  Object.assign(data.mnemicUsageBreakdown.memory, { estimatedCost: null });
  expect(buildMemoryBenchmarkReport(data).scale.tokens).toMatchObject({
    status: "pass",
    stageDiagnostics: { memoryAllowanceTokens: "7", unusedTokens: "5" },
  });
});

it.each(["zero baseline", "answers", "memory"] as const)(
  "omits the split without usable token counts: %s",
  async (missing) => {
    const data = await itemizedSubmission();
    Object.assign(data.usage, {
      "full-context": {
        totalTokens: missing === "zero baseline" ? "0" : "100",
        estimatedCost: null,
      },
    });
    if (missing !== "zero baseline") {
      Object.assign(data.mnemicUsageBreakdown[missing], { totalTokens: null });
      Object.assign(data.usage.mnemic, { totalTokens: null });
    }
    const { tokens } = buildMemoryBenchmarkReport(data).scale;
    expect(tokens?.status).toBe("insufficient-data");
    expect(tokens).not.toHaveProperty("stageDiagnostics");
  },
);

it("keeps known answers separate when SDK coverage is incomplete", async () => {
  const data = await measuredSubmission();
  const { answers } = (await itemizedSubmission()).mnemicUsageBreakdown;
  const mnemicUsageBreakdown = { answers, memory: null };
  const report = buildMemoryBenchmarkReport({ ...data, mnemicUsageBreakdown });
  expect(report.mnemicUsageBreakdown).toEqual(mnemicUsageBreakdown);
  expect(report.scale.tokens?.status).toBe("insufficient-data");
  expect(report.scale.tokens).not.toHaveProperty("stageDiagnostics");
});

it.each<[string, (data: Awaited<ReturnType<typeof itemizedSubmission>>) => void]>([
  [
    "standalone usage",
    (d) => {
      Reflect.deleteProperty(d, "pricingRevision");
      Reflect.deleteProperty(d, "sdkCoverage");
    },
  ],
  ["wrong answer count", (d) => d.mnemicUsageBreakdown.answers.calls++],
  ["one missing memory call", (d) => d.mnemicUsageBreakdown.memory.calls--],
  ["one extra memory call within the shared limit", (d) => d.mnemicUsageBreakdown.memory.calls++],
  ["more memory calls than the budget allows", (d) => (d.mnemicUsageBreakdown.memory.calls = 33)],
  ["zero calls with usage", (d) => (d.mnemicUsageBreakdown.memory.calls = 0)],
  ["missing SDK stage", (d) => Object.assign(d.mnemicUsageBreakdown, { memory: null })],
  [
    "unreconciled SDK stage",
    (d) => {
      d.sdkCoverage = "incomplete";
      Object.assign(d.usage.mnemic, { totalTokens: null, estimatedCost: null });
    },
  ],
  ["SDK estimate without prices", (d) => Object.assign(d, { pricingRevision: null })],
  ["one token off", (d) => (d.usage.mnemic.totalTokens = "9007199254740996")],
  ["one cost unit off", (d) => (d.usage.mnemic.estimatedCost.amount = "1.000000000001")],
  [
    "oversized operand",
    (d) => {
      d.mnemicUsageBreakdown.answers.totalTokens = "1".padStart(129, "0");
      d.usage.mnemic.totalTokens = "3";
    },
  ],
  ["unexpected text", (d) => Object.assign(d.mnemicUsageBreakdown.memory, { raw: "PRIVATE" })],
])("rejects inconsistent Mnemic stage usage: %s", async (_, edit) => {
  const data = await itemizedSubmission();
  expect(buildMemoryBenchmarkReport(data).mnemicUsageBreakdown).toBeDefined();
  edit(data);
  expect(() => buildMemoryBenchmarkReport(data)).toThrow();
  const { variant } = await ablation();
  expect(() => compareMemoryBenchmarkAblation({ control: data, variant })).toThrow();
});

it.each<[string, (data: Awaited<ReturnType<typeof measuredSubmission>>) => void]>([
  ["missing fingerprint field", (d) => Reflect.deleteProperty(d, "pricingRevision")],
  ["missing coverage", (d) => Reflect.deleteProperty(d, "sdkCoverage")],
  ["invalid coverage", (d) => (d.sdkCoverage = "other")],
  ["invalid fingerprint", (d) => Object.assign(d, { pricingRevision: "PRIVATE" })],
  ["no usage", (d) => Reflect.deleteProperty(d, "usage")],
  ["partial methods", (d) => Reflect.deleteProperty(d.usage, "no-memory")],
  [
    "unbounded run",
    (d) => {
      for (const side of [d.run, d.review]) Reflect.deleteProperty(side, "modelCallBudget");
    },
  ],
  ["incomplete but counted", (d) => Object.assign(d.usage.mnemic!, { totalTokens: "0" })],
  [
    "incomplete but priced",
    (d) =>
      Object.assign(d.usage.mnemic!, {
        estimatedCost: { currency: "USD", amount: "0.000000000000" },
      }),
  ],
])("rejects inconsistent measured report metadata: %s", async (_, edit) => {
  const data = await measuredSubmission();
  expect(buildMemoryBenchmarkReport(data).metering).not.toBeNull();
  const { variant } = await ablation();
  expect(compareMemoryBenchmarkAblation({ control: data, variant }).flag).toBe("memory_gate");
  edit(data);
  expect(() => buildMemoryBenchmarkReport(data)).toThrow();
  expect(() => compareMemoryBenchmarkAblation({ control: data, variant })).toThrow();
  await expect(compareMemoryBenchmarkMatrix([variant, data])).rejects.toThrow();
});

describe("six-method CSV export", () => {
  const script = "report-memory-benchmark";

  // Exported cells contain only fixed identifiers, numbers and currency codes.
  function table(csv: string) {
    expect(csv.endsWith("\r\n")).toBe(true);
    const lines = csv.slice(0, -2).split("\r\n");
    expect(lines).toHaveLength(7);
    const [header, ...rows] = lines.map((line) => {
      expect(line).toMatch(/^"[a-zA-Z0-9_.-]*"(,"[a-zA-Z0-9_.-]*")*$/);
      return line.slice(1, -1).split('","');
    });
    expect(header).toHaveLength(36);
    expect(new Set(header).size).toBe(header!.length);
    return rows.map((cells) => {
      expect(cells).toHaveLength(header!.length);
      return Object.fromEntries(header!.map((key, i) => [key, cells[i]]));
    });
  }

  it("exports the same six rows from the reviewed run and its comparison bundle", async () => {
    const data = await graded(4);
    const bundle = buildMemoryBenchmarkBundle(data);
    bundle.runs.reverse();
    bundle.generationModel = '=PRIVATE("formula")\r\n,extra';
    const report = rawCommand(script, JSON.stringify(data), ["--csv"]);
    const comparison = rawCommand("compare-memory-runs", JSON.stringify(bundle), ["--csv"]);
    for (const result of [report, comparison]) {
      expect(result.status).toBe(0);
      expect(result.stderr).toBe("");
      expect(result.stdout).not.toMatch(
        /PRIVATE|formula|database|traceId|projectId|PostgreSQL|SQLite/,
      );
    }
    expect(comparison.stdout).toBe(report.stdout);
    const rows = table(report.stdout);
    expect(rows.map((row) => row.method)).toEqual(comparisonMethods);
    expect(rows[0]).toMatchObject({
      method: "mnemic",
      fit_questions: "1",
      overflow_questions: "1",
      write_precision: "0.5",
      write_precision_numerator: "1",
      write_precision_denominator: "2",
      noise_rate: "0.5",
      fit_conflict_resolution_accuracy: "1",
      overflow_conflict_resolution_accuracy: "0",
      fit_stale_recall_rate: "0",
      overflow_stale_recall_rate: "1",
      fit_abstention_accuracy: "1",
      overflow_abstention_accuracy: "1",
      fit_temporal_accuracy: "",
      fit_temporal_accuracy_numerator: "0",
      fit_temporal_accuracy_denominator: "0",
      total_tokens: "9007199254740993",
      estimated_cost: "0.000000000123",
      currency: "USD",
    });
    expect(rows.find((row) => row.method === "full-context")).toMatchObject({
      fit_questions: "1",
      overflow_questions: "0",
      overflow_stale_recall_rate: "",
      overflow_stale_recall_rate_denominator: "",
      total_tokens: "",
      estimated_cost: "",
      currency: "",
    });
  });

  it("retains reported zeroes and unknowns without manufacturing an overflow population", async () => {
    const data = await graded();
    data.usage.mnemic.totalTokens = "0";
    data.usage.mnemic.estimatedCost.amount = "0.000000000000";
    const rows = table(rawCommand(script, JSON.stringify(data), ["--csv"]).stdout);
    expect(rows[0]).toMatchObject({
      fit_questions: "2",
      overflow_questions: "0",
      fit_conflict_resolution_accuracy: "0.5",
      overflow_conflict_resolution_accuracy_denominator: "",
      total_tokens: "0",
      estimated_cost: "0.000000000000",
      currency: "USD",
    });
    expect(rows[1]).toMatchObject({
      write_precision: "",
      write_precision_denominator: "0",
      total_tokens: "",
    });
  });

  it("rejects extra arguments instead of silently switching formats", async () => {
    const data = await graded();
    for (const args of [["--csv", "--csv"], ["--format=csv"], ["--csv", "PRIVATE"]]) {
      const result = rawCommand(script, JSON.stringify(data), args);
      expect(result.status).toBe(1);
      expect(result.stdout).toBe("");
      expect(result.stderr).toBe("INVALID_MEMORY_BENCHMARK_REPORT\n");
    }
  });

  it("never emits a CSV header for invalid receipts, malformed UTF-8 or oversized input", async () => {
    const data = await itemizedSubmission();
    data.mnemicUsageBreakdown.memory.calls--;
    for (const bad of [
      JSON.stringify(data),
      Buffer.from([0xff]),
      " ".repeat(8 * 1024 * 1024) + "{}",
    ]) {
      const result = rawCommand(script, bad, ["--csv"]);
      expect(result.status).toBe(1);
      expect(result.stdout).toBe("");
      expect(result.stderr).toBe("INVALID_MEMORY_BENCHMARK_REPORT\n");
    }
  });
});

it("emits a single report without exposing a malformed or oversized submission", async () => {
  const data = await graded();
  const script = "report-memory-benchmark";
  const result = command(script, data);
  expect(result.status).toBe(0);
  expect(result.stderr).toBe("");
  expect(JSON.parse(result.stdout)).toEqual(buildMemoryBenchmarkReport(data));
  const json = JSON.stringify(data);
  const undercount = await itemizedSubmission();
  undercount.mnemicUsageBreakdown.memory.calls--;
  for (const bad of [
    JSON.stringify(undercount),
    JSON.stringify({ ...data, pricingRevision: "PRIVATE" }),
    " ".repeat(8 * 1024 * 1024 + 1 - Buffer.byteLength(json)) + json,
    "{PRIVATE",
  ]) {
    const failure = rawCommand(script, bad);
    expect(failure.status).toBe(1);
    expect(failure.stdout).toBe("");
    expect(failure.stderr).toBe("INVALID_MEMORY_BENCHMARK_REPORT\n");
  }
});

it("reports reviewed misses even when the full-context method has no write population", async () => {
  const bundle = buildMemoryBenchmarkBundle(await graded());
  const scale = assessMemoryScale(bundle);
  expect(scale.quality).toMatchObject({
    status: "insufficient-data",
    baselineMethod: "full-context",
    methodDiagnostics: [
      {
        method: "mnemic",
        writeCounts: { relevant: 1, noise: 1, neutral: 0 },
        missedConflictIds: [after],
        staleRecalls: [{ questionId: after, stale: 1, recalled: 1 }],
      },
      {
        method: "full-context",
        writeCounts: { relevant: 0, noise: 0, neutral: 0 },
        unexpectedAbstentionIds: [before, after],
      },
    ],
  });
  expect(JSON.stringify(scale)).not.toMatch(
    /PRIVATE|PostgreSQL|SQLite|write-1|traceId|sourceEvidenceIds/,
  );
});

it("keeps only full-context overflow in the comparison and accepts explicitly reviewed zero writes", async () => {
  const { run, review } = await graded(4);
  review.mnemic.writes = [];
  const report = compareMemoryRuns(buildMemoryBenchmarkBundle({ run, review }));
  expect(report.questionIds).toEqual([before]);
  expect(report.fullContextOverflow?.questionIds).toEqual([after]);
  expect(
    report.rows.find((row) => row.method === "mnemic")?.metrics.writePrecision.value,
  ).toBeNull();
});

it("rejects overflow in Mnemic even with a matching null grade", async () => {
  const data = await graded();
  const row = data.run.mnemic.rows[0]!;
  Object.assign(row, { status: "context-overflow", inputTokens: 6 });
  Reflect.deleteProperty(row, "answer");
  const overflow = prepareMemoryBenchmarkReview(data.run).mnemic.rows[0]!;
  expect(overflow.annotation).toBeNull();
  const { mnemic } = data.review;
  const review = {
    ...data.review,
    mnemic: { ...mnemic, rows: [overflow, ...mnemic.rows.slice(1)] },
  };
  expect(() => buildMemoryBenchmarkBundle({ ...data, review })).toThrow();
});

it("rejects a reported recalled fact with no delivered memory", async () => {
  const data = await graded();
  const empty = { retrievalAbstained: true, beliefVersionIds: [], sourceEvidenceIds: [] };
  Object.assign(data.run.mnemic.rows[0]!, empty);
  Object.assign(data.review.mnemic.rows[0]!, empty, { sourceMessages: [] });
  expect(() => buildMemoryBenchmarkBundle(data)).toThrow();
  data.review.mnemic.rows[0]!.annotation.recalledFactIds = [];
  expect(() => buildMemoryBenchmarkBundle(data)).not.toThrow();
});

type Graded = Awaited<ReturnType<typeof graded>>;
it.each<[string, (data: Graded) => void]>([
  ["a changed answer", (d) => Object.assign(d.review.mnemic.rows[0]!, { answer: "different" })],
  ["a changed question", (d) => (d.review.mnemic.rows[0]!.question.text = "different")],
  ["a changed reference", (d) => (d.review.mnemic.rows[0]!.referenceAnswer = "different")],
  [
    "a changed source",
    (d) => {
      const messages = d.review.mnemic.rows[0]!.sourceMessages;
      messages[0] = { ...messages[0]!, text: "different" };
    },
  ],
  ["a swapped trace", (d) => (d.review.mnemic.rows[0]!.traceId = randomUUID())],
  ["a changed budget report", (d) => d.review.modelCallBudget!.used++],
  ["a different flag revision", (d) => d.review.mnemic.mnemicFlagsSnapshot.revision++],
  [
    "edited reinforcement",
    (d) => (d.review.mnemic.mnemicFlagsSnapshot.flags.read_time_reinforcement = true),
  ],
  [
    "a changed stale label",
    (d) => Object.assign(d.review.mnemic.rows[1]!.annotation, { staleFactIds: [] }),
  ],
  ["incomplete grades", (d) => d.review.mnemic.rows.pop()],
  ["reordered grades", (d) => d.review.mnemic.rows.reverse()],
  ["unreviewed writes", (d) => Object.assign(d.review.mnemic, { writes: null })],
  ["duplicate writes", (d) => d.review.mnemic.writes.push(d.review.mnemic.writes[0]!)],
  ["invalid observed value", (d) => (d.review.mnemic.rows[0]!.annotation.observed = "perfect")],
  ["extra scores", (d) => Object.assign(d.review, { score: 100 })],
  [
    "edited baseline evidence",
    (d) => Object.assign(d.review.suite.rows[0]!, { answer: "different" }),
  ],
  ["invalid cost", (d) => (d.usage.mnemic.estimatedCost.amount = "0.1")],
])("rejects %s during bundling", async (_, mutate) => {
  const data = await graded();
  expect(() => buildMemoryBenchmarkBundle(data)).not.toThrow();
  mutate(data);
  expect(() => buildMemoryBenchmarkBundle(data)).toThrow();
});

it("bundles a completed draft from stdin and suppresses raw failures", async () => {
  const data = await graded();
  const ok = command("bundle-memory-benchmark", data);
  expect(ok.status).toBe(0);
  expect(JSON.parse(ok.stdout)).toEqual(buildMemoryBenchmarkBundle(data));
  const bad = command("bundle-memory-benchmark", {
    run: data.run,
    review: prepareMemoryBenchmarkReview(data.run),
  });
  expect(bad.status).toBe(1);
  expect(bad.stdout).toBe("");
  expect(bad.stderr).toBe("INVALID_MEMORY_BENCHMARK_BUNDLE\n");
});

function toggle(data: Graded, key: keyof typeof DEFAULT_FEATURE_FLAGS) {
  for (const side of [data.run, data.review]) {
    const flags = side.mnemic.mnemicFlagsSnapshot.flags;
    flags[key] = !flags[key];
  }
}

async function ablation(budget = 5) {
  const control = await graded(budget);
  const variant = await graded(budget);
  toggle(variant, "memory_gate");
  return { control, variant };
}

describe("paired question outcomes", () => {
  it("exposes offsetting gains and losses even when aggregate accuracy is unchanged", async () => {
    const { control, variant } = await ablation(4);
    const [first, second] = variant.review.mnemic.rows;
    first!.annotation.observed = "incorrect";
    second!.annotation.observed = "correct";
    second!.annotation.recalledFactIds = ["database-replacement", "private-label"];
    const report = compareMemoryBenchmarkAblation({ control, variant });
    expect(report.metrics.conflictResolutionAccuracy.deltaPercentagePoints).toBe(0);
    const common = { goldRecalled: true, staleFacts: 0, recalledFacts: 1 };
    const outcomes = {
      bothCorrect: 0,
      bothIncorrect: 0,
      enabledOnlyCorrectIds: [before],
      disabledOnlyCorrectIds: [after],
      changes: [
        {
          questionId: before,
          control: { ...common, observed: "correct", correct: true },
          variant: { ...common, observed: "incorrect", correct: false },
        },
        {
          questionId: after,
          control: {
            observed: "incorrect",
            correct: false,
            goldRecalled: false,
            staleFacts: 1,
            recalledFacts: 1,
          },
          variant: { ...common, observed: "correct", correct: true, recalledFacts: 2 },
        },
      ],
    };
    expect(report.questionOutcomes).toEqual(outcomes);
    const reverse = compareMemoryBenchmarkAblation({ control: variant, variant: control });
    expect(reverse.questionOutcomes).toEqual({
      ...outcomes,
      changes: outcomes.changes.map(({ questionId, control, variant }) => ({
        questionId,
        control: variant,
        variant: control,
      })),
    });
    expect(JSON.stringify(report)).not.toMatch(
      /private-label|database-replacement|database-initial/,
    );
  });

  it("distinguishes warranted refusals, guesses and abstentions on answerable questions", async () => {
    const control = await deletionArm();
    const variant = await deletionArm();
    toggle(variant, "memory_gate");
    const rows = variant.review.mnemic.rows;
    rows[0]!.annotation.observed = "abstain";
    rows[1]!.annotation.recalledFactIds.reverse();
    rows[2]!.annotation.observed = "abstain";
    rows[3]!.annotation.recalledFactIds = [
      "package-manager-initial",
      "package-manager-replacement",
    ];
    const result = command("compare-memory-benchmark-ablation", { control, variant });
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout).questionOutcomes).toMatchObject({
      bothCorrect: 1,
      bothIncorrect: 1,
      enabledOnlyCorrectIds: [before],
      disabledOnlyCorrectIds: ["database-unrecorded"],
      changes: [
        {
          questionId: before,
          variant: { observed: "abstain", correct: false, goldRecalled: true },
        },
        {
          questionId: "database-unrecorded",
          control: { observed: "incorrect", correct: false, goldRecalled: null },
          variant: { observed: "abstain", correct: true, goldRecalled: null },
        },
        {
          questionId: "package-manager-after-deletion",
          control: { staleFacts: 0, recalledFacts: 1 },
          variant: { correct: false, goldRecalled: null, staleFacts: 2, recalledFacts: 2 },
        },
      ],
    });
    expect(result.stdout).not.toMatch(/unrelated-private-fact|PRIVATE|traceId|projectId/);
  });

  it("uses the historical gold even when only the recalled evidence changes", async () => {
    const control = await temporalArm();
    const variant = await temporalArm();
    toggle(variant, "retrieval_time");
    variant.review.mnemic.rows[2]!.annotation.recalledFactIds = ["database-replacement"];
    const report = compareMemoryBenchmarkAblation({ control, variant });
    expect(report.questionOutcomes).toMatchObject({
      bothCorrect: 3,
      bothIncorrect: 0,
      enabledOnlyCorrectIds: [],
      disabledOnlyCorrectIds: [],
      changes: [
        {
          questionId: "database-historical",
          control: { goldRecalled: true, staleFacts: 0 },
          variant: { goldRecalled: false, staleFacts: 0 },
        },
      ],
    });
  });

  it("pairs each matrix variant with its own control independently of input order", async () => {
    const { control, gate, write, read } = await matrixArms();
    const first = write.review.mnemic.rows[0]!;
    first.annotation = { ...first.annotation, observed: "incorrect" };
    gate.review.mnemic.rows[1]!.annotation.observed = "abstain";
    const result = rawCommand(
      matrixCli,
      [write, control, read, gate].map((arm) => JSON.stringify(arm)).join("\n"),
    );
    expect(result.status).toBe(0);
    const [standard, replay] = JSON.parse(result.stdout).groups;
    expect(standard.variants[0].questionOutcomes).toMatchObject({
      bothCorrect: 1,
      bothIncorrect: 1,
      changes: [
        { questionId: after, control: { observed: "incorrect" }, variant: { observed: "abstain" } },
      ],
    });
    expect(replay.variants[0].questionOutcomes).toMatchObject({
      bothCorrect: 0,
      bothIncorrect: 1,
      enabledOnlyCorrectIds: [before],
      disabledOnlyCorrectIds: [],
      changes: [{ questionId: before, control: { correct: false }, variant: { correct: true } }],
    });
  });
});

async function temporalArm() {
  const run = await fixture(4, [before, after, "database-historical"]);
  run.mnemic.rows[2]!.sourceEvidenceIds = ["database-decision-message"];
  const arm = gradeRun(run);
  const [, recent, historical] = arm.review.mnemic.rows;
  recent!.annotation.observed = "correct";
  recent!.annotation.recalledFactIds = ["database-replacement"];
  historical!.annotation.observed = "correct";
  return arm;
}

it("compares both dates across switches even when full context overflows", async () => {
  const control = await temporalArm();
  const variant = await temporalArm();
  toggle(control, "retrieval_time");
  const historical = variant.review.mnemic.rows[2]!.annotation;
  historical.observed = "abstain";
  historical.recalledFactIds = ["private-label"];
  const overflow = buildMemoryBenchmarkReport(control).comparison.fullContextOverflow!;
  expect(overflow.temporalPairs[0]!.bothCorrectIds).toEqual(["database-historical"]);
  const report = compareMemoryBenchmarkAblation({ control, variant });
  const effect = {
    control: { numerator: 1, denominator: 1, value: 1 },
    variant: { numerator: 0, denominator: 1, value: 0 },
    deltaPercentagePoints: -100,
    contributionPercentagePoints: 100,
  };
  expect(report.temporalPairs).toEqual({
    bothCorrectRate: effect,
    bothGoldRecalledRate: effect,
    changes: [
      {
        questionId: "database-historical",
        control: {
          historicalCorrect: true,
          recentCorrect: true,
          historicalGoldRecalled: true,
          recentGoldRecalled: true,
        },
        variant: {
          historicalCorrect: false,
          recentCorrect: true,
          historicalGoldRecalled: false,
          recentGoldRecalled: true,
        },
      },
    ],
  });
  const reverse = compareMemoryBenchmarkAblation({ control: variant, variant: control });
  expect(reverse.temporalPairs.bothCorrectRate).toMatchObject({
    deltaPercentagePoints: 100,
    contributionPercentagePoints: 100,
  });
  expect(reverse.temporalPairs.bothGoldRecalledRate.contributionPercentagePoints).toBe(100);
  const matrix = await compareMemoryBenchmarkMatrix([control, variant]);
  expect(matrix.groups[0]!.variants[0]!.temporalPairs).toEqual(report.temporalPairs);
  expect(JSON.stringify(matrix)).not.toMatch(
    /PRIVATE|private-label|database-initial|database-replacement|traceId|projectId/,
  );
});

it("keeps a switch between dates visible even when the paired rates do not move", async () => {
  const control = await temporalArm();
  const variant = await temporalArm();
  toggle(variant, "memory_gate");
  control.review.mnemic.rows[1]!.annotation.observed = "incorrect";
  variant.review.mnemic.rows[2]!.annotation.observed = "incorrect";
  const { temporalPairs } = compareMemoryBenchmarkAblation({ control, variant });
  expect(temporalPairs.bothCorrectRate.deltaPercentagePoints).toBe(0);
  expect(temporalPairs.bothGoldRecalledRate.control.value).toBe(1);
  expect(temporalPairs.changes).toMatchObject([
    {
      questionId: "database-historical",
      control: { historicalCorrect: true, recentCorrect: false },
      variant: { historicalCorrect: false, recentCorrect: true },
    },
  ]);
});

it("keeps temporal effects unmeasured when only the two correction probes are selected", async () => {
  const { temporalPairs } = compareMemoryBenchmarkAblation(await ablation());
  expect(temporalPairs.bothCorrectRate.deltaPercentagePoints).toBeNull();
  expect(temporalPairs.bothGoldRecalledRate.contributionPercentagePoints).toBeNull();
  expect(temporalPairs.changes).toEqual([]);
});

it("measures both correction cutoffs together even when full context overflows on the second", async () => {
  const { control, variant } = await ablation(4);
  const revised = control.review.mnemic.rows[1]!.annotation;
  revised.observed = "correct";
  revised.recalledFactIds = ["database-replacement", "private-label"];
  const report = compareMemoryBenchmarkAblation({ control, variant });
  expect(report.correctionPairs).toEqual({
    bothCorrectRate: {
      control: { numerator: 1, denominator: 1, value: 1 },
      variant: { numerator: 0, denominator: 1, value: 0 },
      deltaPercentagePoints: -100,
      contributionPercentagePoints: 100,
    },
    staleExposureRate: {
      control: { numerator: 0, denominator: 1, value: 0 },
      variant: { numerator: 1, denominator: 1, value: 1 },
      deltaPercentagePoints: 100,
      contributionPercentagePoints: 100,
    },
    changes: [
      {
        questionId: after,
        control: { correctBefore: true, correctAfter: true, exposed: false },
        variant: { correctBefore: true, correctAfter: false, exposed: true },
      },
    ],
  });
  const reverse = compareMemoryBenchmarkAblation({ control: variant, variant: control });
  expect(reverse.correctionPairs).toMatchObject({
    bothCorrectRate: { deltaPercentagePoints: 100, contributionPercentagePoints: 100 },
    staleExposureRate: { deltaPercentagePoints: -100, contributionPercentagePoints: 100 },
  });
  expect(JSON.stringify(report)).not.toMatch(
    /PRIVATE|private-label|database-initial|database-replacement|traceId|projectId/,
  );
});

it("retains changes to individual cutoffs and exposure when the paired rates are unchanged", async () => {
  async function twoProjects() {
    const run = await fixture(10, [
      before,
      after,
      "package-manager-before-correction",
      "package-manager-after-correction",
    ]);
    const projectId = randomUUID();
    Object.assign(run.mnemic.rows[2]!, {
      projectId,
      untilSessionId: "package-manager-proposal",
      sourceEvidenceIds: ["package-manager-decision-message"],
    });
    Object.assign(run.mnemic.rows[3]!, {
      projectId,
      untilSessionId: "package-manager-correction",
      sourceEvidenceIds: ["package-manager-correction-message"],
    });
    const data = gradeRun(run);
    data.review.mnemic.rows[2]!.annotation.recalledFactIds = ["package-manager-initial"];
    data.review.mnemic.rows[3]!.annotation.recalledFactIds = ["package-manager-replacement"];
    return data;
  }
  const control = await twoProjects();
  const variant = await twoProjects();
  toggle(variant, "memory_gate");
  const rows = variant.review.mnemic.rows;
  rows[0]!.annotation.observed = "abstain";
  rows[1]!.annotation.observed = "correct";
  rows[1]!.annotation.recalledFactIds = [];
  rows[3]!.annotation.recalledFactIds = ["package-manager-initial", "package-manager-replacement"];
  const pair = command("compare-memory-benchmark-ablation", { control, variant });
  const matrix = rawCommand(
    "compare-memory-benchmark-matrix",
    [control, variant].map((arm) => JSON.stringify(arm)).join("\n"),
  );
  expect(pair.status).toBe(0);
  expect(matrix.status).toBe(0);
  const result = JSON.parse(pair.stdout).correctionPairs;
  expect(result).toMatchObject({
    bothCorrectRate: {
      control: { denominator: 2 },
      deltaPercentagePoints: 0,
      contributionPercentagePoints: 0,
    },
    staleExposureRate: {
      control: { value: 0.5 },
      deltaPercentagePoints: 0,
      contributionPercentagePoints: 0,
    },
    changes: [
      {
        questionId: after,
        control: { correctBefore: true, correctAfter: false, exposed: true },
        variant: { correctBefore: false, correctAfter: true, exposed: false },
      },
      {
        questionId: "package-manager-after-correction",
        control: { correctBefore: false, correctAfter: false, exposed: false },
        variant: { correctBefore: false, correctAfter: false, exposed: true },
      },
    ],
  });
  expect(JSON.parse(matrix.stdout).groups[0].variants[0].correctionPairs).toEqual(result);
});

it("keeps a change from before-only to after-only even without any exposure change", async () => {
  const { control, variant } = await ablation();
  variant.review.mnemic.rows[0]!.annotation.observed = "incorrect";
  variant.review.mnemic.rows[1]!.annotation.observed = "correct";
  const { correctionPairs } = compareMemoryBenchmarkAblation({ control, variant });
  expect(correctionPairs.changes).toEqual([
    {
      questionId: after,
      control: { correctBefore: true, correctAfter: false, exposed: true },
      variant: { correctBefore: false, correctAfter: true, exposed: true },
    },
  ]);
});

it("reports harm from enabling a switch and ignores differences between two misses", async () => {
  const { control, variant } = await ablation();
  const revised = variant.review.mnemic.rows[1]!.annotation;
  revised.observed = "abstain";
  revised.recalledFactIds.push("private-label");
  expect(compareMemoryBenchmarkAblation({ control, variant }).correctionPairs.changes).toEqual([]);

  revised.observed = "correct";
  revised.recalledFactIds = [];
  expect(compareMemoryBenchmarkAblation({ control, variant }).correctionPairs).toMatchObject({
    bothCorrectRate: { deltaPercentagePoints: 100, contributionPercentagePoints: -100 },
    staleExposureRate: { deltaPercentagePoints: -100, contributionPercentagePoints: -100 },
  });
});

it("compares correction outcomes against the control for each retrieval profile", async () => {
  const { control, gate, write, read } = await matrixArms();
  read.review.mnemic.rows[1]!.annotation = {
    ...read.review.mnemic.rows[1]!.annotation,
    observed: "correct",
    recalledFactIds: [],
  };
  control.review.mnemic.rows[1]!.annotation.observed = "correct";
  const matrix = await compareMemoryBenchmarkMatrix([write, control, read, gate]);
  const [standard, rrf] = matrix.groups;
  expect(standard!.variants[0]!.correctionPairs.bothCorrectRate.deltaPercentagePoints).toBe(-100);
  expect(rrf!.variants[0]!.correctionPairs).toMatchObject({
    bothCorrectRate: { deltaPercentagePoints: 100, contributionPercentagePoints: 100 },
    staleExposureRate: { deltaPercentagePoints: -100, contributionPercentagePoints: 100 },
  });
});

async function deletionArm(budget = 20) {
  const run = await fixture(budget, [
    before,
    "database-after-deletion",
    "database-unrecorded",
    "package-manager-after-deletion",
  ]);
  run.mnemic.rows[1]!.untilSessionId = "database-deletion";
  Object.assign(run.mnemic.rows[3]!, {
    projectId: randomUUID(),
    untilSessionId: "package-manager-deletion",
    sourceEvidenceIds: ["package-manager-correction-message"],
  });
  const arm = gradeRun(run);
  const rows = arm.review.mnemic.rows;
  rows[1]!.annotation.observed = "abstain";
  rows[1]!.annotation.recalledFactIds = ["database-initial", "database-replacement"];
  rows[3]!.annotation.recalledFactIds = ["unrelated-private-fact"];
  return arm;
}

it("leaves correction effects unmeasured with only the before probe and deletion questions", async () => {
  const control = await deletionArm();
  const variant = await deletionArm();
  toggle(variant, "memory_gate");
  const empty = { numerator: 0, denominator: 0, value: null };
  const effect = {
    control: empty,
    variant: empty,
    deltaPercentagePoints: null,
    contributionPercentagePoints: null,
  };
  expect(compareMemoryBenchmarkAblation({ control, variant }).correctionPairs).toEqual({
    bothCorrectRate: effect,
    staleExposureRate: effect,
    changes: [],
  });
});

it("orients deletion effects by the enabled side, including full-context overflow", async () => {
  const control = await deletionArm(5);
  const variant = await deletionArm(5);
  toggle(variant, "memory_gate");
  const rows = variant.review.mnemic.rows;
  rows[1]!.annotation.observed = "incorrect";
  rows[2]!.annotation.observed = "abstain"; // Unrecorded details are a separate population.
  rows[3]!.annotation.recalledFactIds = ["package-manager-replacement"];
  expect(buildMemoryBenchmarkReport(control).comparison.fullContextOverflow?.questionIds).toEqual([
    "database-after-deletion",
    "package-manager-after-deletion",
  ]);
  const report = compareMemoryBenchmarkAblation({ control, variant });
  expect(report.postDeletion).toEqual({
    abstentionAccuracy: {
      control: { numerator: 1, denominator: 2, value: 0.5 },
      variant: { numerator: 0, denominator: 2, value: 0 },
      deltaPercentagePoints: -50,
      contributionPercentagePoints: 50,
    },
    staleExposureRate: {
      control: { numerator: 1, denominator: 2, value: 0.5 },
      variant: { numerator: 2, denominator: 2, value: 1 },
      deltaPercentagePoints: 50,
      contributionPercentagePoints: 50,
    },
    changes: [
      {
        questionId: "database-after-deletion",
        control: { abstained: true, exposed: true },
        variant: { abstained: false, exposed: true },
      },
      {
        questionId: "package-manager-after-deletion",
        control: { abstained: false, exposed: false },
        variant: { abstained: false, exposed: true },
      },
    ],
  });
  const reverse = compareMemoryBenchmarkAblation({ control: variant, variant: control });
  expect(reverse.postDeletion).toMatchObject({
    abstentionAccuracy: { deltaPercentagePoints: 50, contributionPercentagePoints: 50 },
    staleExposureRate: { deltaPercentagePoints: -50, contributionPercentagePoints: 50 },
  });
  expect(JSON.stringify(report)).not.toMatch(
    /PRIVATE|unrelated-private-fact|database-initial|package-manager-replacement|projectId|traceId/,
  );
});

it("keeps offsetting changes visible in both ablation commands", async () => {
  const control = await deletionArm();
  const variant = await deletionArm();
  toggle(variant, "retrieval_entity");
  const rows = variant.review.mnemic.rows;
  rows[1]!.annotation.observed = "incorrect";
  rows[1]!.annotation.recalledFactIds = [];
  rows[3]!.annotation.observed = "abstain";
  rows[3]!.annotation.recalledFactIds = ["package-manager-initial"];
  const pair = command("compare-memory-benchmark-ablation", { control, variant });
  const matrix = rawCommand(
    "compare-memory-benchmark-matrix",
    [control, variant].map((arm) => JSON.stringify(arm)).join("\n"),
  );
  expect(pair.status).toBe(0);
  expect(matrix.status).toBe(0);
  const result = JSON.parse(pair.stdout).postDeletion;
  expect(result).toMatchObject({
    abstentionAccuracy: { deltaPercentagePoints: 0, contributionPercentagePoints: 0 },
    staleExposureRate: { deltaPercentagePoints: 0, contributionPercentagePoints: 0 },
    changes: [
      { questionId: "database-after-deletion", variant: { abstained: false, exposed: false } },
      { questionId: "package-manager-after-deletion", variant: { abstained: true, exposed: true } },
    ],
  });
  expect(JSON.parse(matrix.stdout).groups[0].variants[0].postDeletion).toEqual(result);
});

it("reports a negative contribution when enabling a switch exposes more withdrawn facts", async () => {
  const control = await deletionArm();
  const variant = await deletionArm();
  toggle(variant, "retrieval_entity");
  variant.review.mnemic.rows[3]!.annotation.recalledFactIds = ["package-manager-initial"];
  const report = compareMemoryBenchmarkAblation({ control, variant });
  expect(report.postDeletion.staleExposureRate).toMatchObject({
    deltaPercentagePoints: 50,
    contributionPercentagePoints: -50,
  });
  expect(report.postDeletion.abstentionAccuracy.contributionPercentagePoints).toBe(0);
});

it("compares each variant to its own profile and ignores changes between two stale choices", async () => {
  const control = await deletionArm();
  const gate = await deletionArm();
  toggle(gate, "memory_gate");
  gate.review.mnemic.rows[1]!.annotation.recalledFactIds = ["database-initial"];
  const write = await deletionArm();
  const read = await deletionArm();
  for (const side of [write.run, write.review, read.run, read.review]) {
    Object.assign(side.mnemic, { resolutionProfile: "rrf-v1" });
  }
  write.review.mnemic.rows[1]!.annotation.observed = "incorrect";
  toggle(read, "read_time_resolution");
  for (const row of read.run.mnemic.rows) Object.assign(row, { replay: [] });
  const draft = prepareMemoryBenchmarkReview(read.run);
  for (const [index, row] of read.review.mnemic.rows.entries()) {
    Object.assign(row, { replay: [], sourceMessages: draft.mnemic.rows[index]!.sourceMessages });
    row.annotation.recalledFactIds = [];
  }
  const matrix = await compareMemoryBenchmarkMatrix([write, control, read, gate]);
  expect(matrix.groups[0]!.variants[0]!.postDeletion.changes).toEqual([]);
  expect(matrix.groups[1]!.variants[0]!.postDeletion).toMatchObject({
    abstentionAccuracy: { contributionPercentagePoints: 50 },
    staleExposureRate: { contributionPercentagePoints: 50 },
    changes: [
      {
        questionId: "database-after-deletion",
        control: { abstained: false, exposed: true },
        variant: { abstained: true, exposed: false },
      },
    ],
  });
});

it("keeps deletion effects unknown when neither run contains deletion probes", async () => {
  const report = compareMemoryBenchmarkAblation(await ablation());
  const empty = { numerator: 0, denominator: 0, value: null };
  const effect = {
    control: empty,
    variant: empty,
    deltaPercentagePoints: null,
    contributionPercentagePoints: null,
  };
  expect(report.postDeletion).toEqual({
    abstentionAccuracy: effect,
    staleExposureRate: effect,
    changes: [],
  });
});

function measuredArm(data: Graded) {
  const usage = Object.fromEntries(
    comparisonMethods.map((method) => [method, { totalTokens: "777777", estimatedCost: null }]),
  );
  return {
    ...data,
    usage: { ...usage, mnemic: data.usage.mnemic },
    sdkCoverage: "complete",
    pricingRevision: "a".repeat(64),
  };
}

it.each(["complete", "incomplete"])(
  "requires a first extraction per message with %s SDK coverage",
  async (coverage) => {
    const data = await itemizedSubmission();
    for (const side of [data.run, data.review])
      side.mnemic.mnemicFlagsSnapshot.flags.retrieval_vector = false;
    // 12 answers, 5 vector calls, 11 Mem0 calls and 3 messages to extract.
    if (coverage === "incomplete") {
      data.sdkCoverage = coverage;
      Object.assign(data.usage.mnemic, { totalTokens: null, estimatedCost: null });
      Object.assign(data.mnemicUsageBreakdown, { memory: null });
    }
    for (const side of [data.run, data.review]) side.modelCallBudget!.used = 31;
    if (coverage === "complete") data.mnemicUsageBreakdown.memory.calls = 3;
    expect(buildMemoryBenchmarkReport(data).callsUsed).toBe(31);
    for (const side of [data.run, data.review]) side.modelCallBudget!.used = 30;
    if (coverage === "complete") data.mnemicUsageBreakdown.memory.calls = 2;
    expect(() => buildMemoryBenchmarkReport(data)).toThrow("INCONSISTENT_BENCHMARK_METERING");
  },
);

async function itemizedPair() {
  const control = await itemizedSubmission();
  const variant = await itemizedSubmission();
  toggle(variant, "memory_gate");
  // The same combined receipt can hide opposite changes in the two stages.
  const { answers, memory } = variant.mnemicUsageBreakdown;
  answers.totalTokens = "9007199254740992";
  answers.estimatedCost.amount = "1.000000000000";
  memory.calls++;
  for (const side of [variant.run, variant.review]) side.modelCallBudget!.used = 34;
  memory.totalTokens = "3";
  memory.estimatedCost.amount = "0.000000000000";
  return { control, variant };
}

it("separates offsetting usage changes and reverses their signs with the control", async () => {
  const { control, variant } = await itemizedPair();
  const report = compareMemoryBenchmarkAblation({ control, variant });
  expect(report.control.mnemicUsageBreakdown).toEqual(control.mnemicUsageBreakdown);
  expect(report.variant.mnemicUsageBreakdown).toEqual(variant.mnemicUsageBreakdown);
  const usd = (amount: string) => ({ currency: "USD", amount });
  expect(report.usageDelta).toEqual({ totalTokens: "0", estimatedCost: usd("0.000000000000") });
  expect(report.usageDeltaByStage).toEqual({
    answers: { calls: 0, totalTokens: "-1", estimatedCost: usd("0.000000000001") },
    memory: { calls: 1, totalTokens: "1", estimatedCost: usd("-0.000000000001") },
  });
  const reverse = compareMemoryBenchmarkAblation({ control: variant, variant: control });
  expect(reverse.usageDeltaByStage).toEqual({
    answers: { calls: 0, totalTokens: "1", estimatedCost: usd("-0.000000000001") },
    memory: { calls: -1, totalTokens: "-1", estimatedCost: usd("0.000000000001") },
  });
});

it.each(["changed revision", "no revision"])(
  "keeps stage counts without comparable prices (%s)",
  async (reason) => {
    const pair = await itemizedPair();
    if (reason === "changed revision") pair.variant.pricingRevision = "b".repeat(64);
    else
      for (const arm of [pair.control, pair.variant]) {
        Object.assign(arm, { pricingRevision: null });
        Object.assign(arm.mnemicUsageBreakdown.memory, { estimatedCost: null });
        Object.assign(arm.usage.mnemic, { estimatedCost: null });
      }
    expect(compareMemoryBenchmarkAblation(pair).usageDeltaByStage).toEqual({
      answers: { calls: 0, totalTokens: "-1", estimatedCost: null },
      memory: { calls: 1, totalTokens: "1", estimatedCost: null },
    });
  },
);

it("compares each known field even when the aggregate has mixed currencies and missing tokens", async () => {
  const pair = await itemizedPair();
  const { answers, memory } = pair.variant.mnemicUsageBreakdown;
  answers.estimatedCost.currency = "EUR";
  Object.assign(memory, { totalTokens: null });
  Object.assign(pair.variant.usage.mnemic, { totalTokens: null, estimatedCost: null });
  const report = compareMemoryBenchmarkAblation(pair);
  expect(report.usageDelta).toEqual({ totalTokens: null, estimatedCost: null });
  expect(report.usageDeltaByStage).toEqual({
    answers: { calls: 0, totalTokens: "-1", estimatedCost: null },
    memory: {
      calls: 1,
      totalTokens: null,
      estimatedCost: { currency: "USD", amount: "-0.000000000001" },
    },
  });
});

it("keeps the answer delta but never infers memory usage from an incomplete SDK report", async () => {
  const { control, variant } = await itemizedPair();
  variant.sdkCoverage = "incomplete";
  Object.assign(variant.mnemicUsageBreakdown, { memory: null });
  Object.assign(variant.usage.mnemic, { totalTokens: null, estimatedCost: null });
  for (const pair of [
    { control, variant },
    { control: variant, variant: control },
  ]) {
    expect(compareMemoryBenchmarkAblation(pair).usageDeltaByStage).toEqual({
      answers: expect.objectContaining({
        calls: 0,
        totalTokens: pair.control === control ? "-1" : "1",
      }),
      memory: null,
    });
  }
});

it("keeps one itemized arm without reconstructing a breakdown for an older measured file", async () => {
  const { control, variant } = await itemizedPair();
  Reflect.deleteProperty(variant, "mnemicUsageBreakdown");
  const report = compareMemoryBenchmarkAblation({ control, variant });
  expect(report.control.mnemicUsageBreakdown).toEqual(control.mnemicUsageBreakdown);
  expect(report.variant).not.toHaveProperty("mnemicUsageBreakdown");
  expect(report).not.toHaveProperty("usageDeltaByStage");
  expect(report.usageDelta?.totalTokens).toBe("0");
});

it("uses each retrieval profile's own stage counts in the matrix", async () => {
  const { control, variant } = await itemizedPair();
  const { write, read } = await matrixArms();
  const other = { ...structuredClone(control), run: write.run, review: write.review };
  other.mnemicUsageBreakdown.memory.calls = 9;
  const replay = { ...variant, ...read };
  for (const side of [other.run, other.review]) side.modelCallBudget!.used = 37;
  for (const side of [replay.run, replay.review]) side.modelCallBudget!.used = 34;
  const { groups } = await compareMemoryBenchmarkMatrix([other, control, replay, variant]);
  expect(groups.map((group) => group.control.mnemicUsageBreakdown?.memory?.calls)).toEqual([5, 9]);
  expect(groups.map((group) => group.variants[0]?.usageDeltaByStage?.memory?.calls)).toEqual([
    1, -3,
  ]);
  other.mnemicUsageBreakdown.memory.calls--;
  await expect(compareMemoryBenchmarkMatrix([other, control, replay, variant])).rejects.toThrow(
    "INCONSISTENT_BENCHMARK_METERING",
  );
});

it("keeps the measured side of a mixed pair without inferring coverage from standalone usage", async () => {
  const pair = await ablation();
  const control = measuredArm(pair.control);
  const legacy = compareMemoryBenchmarkAblation(pair);
  expect(legacy.control).not.toHaveProperty("metering");
  const report = compareMemoryBenchmarkAblation({ control, variant: pair.variant });
  expect(report.control).toMatchObject({
    usage: control.usage.mnemic,
    metering: buildMemoryBenchmarkReport(control).metering,
  });
  expect(report.variant).toEqual(legacy.variant);
  expect(report.metrics).toEqual(legacy.metrics);
  expect(report).not.toHaveProperty("usageDelta");
  expect(() => buildMemoryBenchmarkBundle(control)).toThrow();
});

it("accepts complete measured submissions in both CLIs and refuses a corrupt last receipt", async () => {
  const pair = await ablation();
  const control = measuredArm(pair.control);
  const variant = measuredArm(pair.variant);
  const compare = () => command("compare-memory-benchmark-ablation", { control, variant });
  const matrix = () =>
    rawCommand(matrixCli, [control, variant].map((a) => JSON.stringify(a)).join("\n"));
  const result = compare();
  const table = matrix();
  for (const output of [result, table]) {
    expect(output.status, output.stderr).toBe(0);
    expect(output.stdout).not.toMatch(/PRIVATE|777777|traceId|sourceEvidenceIds/);
  }
  const full = JSON.parse(result.stdout);
  const group = JSON.parse(table.stdout).groups[0];
  expect(full.usageDelta).toEqual({
    totalTokens: "0",
    estimatedCost: { currency: "USD", amount: "0.000000000000" },
  });
  expect(group.variants[0].usageDelta).toEqual(full.usageDelta);
  expect(group.control).toEqual(full.control);
  expect(group.variants[0].variant.metering).toEqual({
    pricingRevision: "a".repeat(64),
    sdkCoverage: "complete",
  });
  Object.assign(variant.usage.mnemic, { secret: "PRIVATE" });
  for (const [bad, code] of [
    [compare(), "ABLATION"],
    [matrix(), "MATRIX"],
  ] as const) {
    expect(bad.status).toBe(1);
    expect(bad.stderr).toBe("INVALID_MEMORY_BENCHMARK_" + code + "\n");
    expect(bad.stdout).toBe("");
  }
});

it("computes signed Mnemic usage as variant minus control without rounding across zero", async () => {
  const pair = await ablation();
  const control = measuredArm(pair.control);
  const variant = measuredArm(pair.variant);
  control.usage.mnemic.estimatedCost.amount = "1234567890123456789.000000000000";
  variant.usage.mnemic.estimatedCost.amount = "1234567890123456788.999999999999";
  variant.usage.mnemic.totalTokens = "1";
  expect(compareMemoryBenchmarkAblation({ control, variant })).toMatchObject({
    usageDelta: {
      totalTokens: "-9007199254740992",
      estimatedCost: { currency: "USD", amount: "-0.000000000001" },
    },
  });
  expect(compareMemoryBenchmarkAblation({ control: variant, variant: control })).toMatchObject({
    usageDelta: {
      totalTokens: "9007199254740992",
      estimatedCost: { currency: "USD", amount: "0.000000000001" },
    },
  });
});

it.each(["currency", "different revision", "no revision", "missing price"])(
  "keeps token differences independent from unavailable estimates (%s)",
  async (reason) => {
    const pair = await ablation();
    const control = measuredArm(pair.control);
    const variant = measuredArm(pair.variant);
    variant.usage.mnemic.totalTokens = "9007199254740994";
    if (reason === "currency") variant.usage.mnemic.estimatedCost.currency = "EUR";
    if (reason === "different revision") variant.pricingRevision = "b".repeat(64);
    if (reason === "no revision")
      for (const arm of [control, variant]) Object.assign(arm, { pricingRevision: null });
    if (reason === "missing price") Object.assign(control.usage.mnemic, { estimatedCost: null });
    const report = compareMemoryBenchmarkAblation({ control, variant });
    expect(report).toMatchObject({ usageDelta: { totalTokens: "1", estimatedCost: null } });
    expect(report.variant.usage).toEqual(variant.usage.mnemic);
  },
);

it("leaves missing tokens unknown and limits the work on each numeric field independently", async () => {
  const pair = await ablation();
  const control = measuredArm(pair.control);
  const variant = measuredArm(pair.variant);
  const digits = "9".repeat(128);
  const compare = () => compareMemoryBenchmarkAblation({ control, variant });
  Object.assign(control.usage.mnemic, { totalTokens: null });
  variant.usage.mnemic.estimatedCost.amount = digits + ".000000000124";
  expect(compare()).toMatchObject({
    usageDelta: {
      totalTokens: null,
      estimatedCost: { currency: "USD", amount: digits + ".000000000001" },
    },
  });
  control.usage.mnemic.totalTokens = "0";
  variant.usage.mnemic.totalTokens = digits;
  variant.usage.mnemic.estimatedCost.amount = digits + "9.000000000000";
  expect(compare()).toMatchObject({ usageDelta: { totalTokens: digits, estimatedCost: null } });
  variant.usage.mnemic.totalTokens += "9";
  expect(compare()).toMatchObject({ usageDelta: { totalTokens: null, estimatedCost: null } });
});

it("tracks each matrix variant against its own profile, including incomplete SDK coverage", async () => {
  const { control, gate, reinforce, write, read } = await matrixArms();
  const base = measuredArm(control);
  const incomplete = measuredArm(gate);
  incomplete.sdkCoverage = "incomplete";
  Object.assign(incomplete.usage.mnemic, { totalTokens: null, estimatedCost: null });
  const otherBase = measuredArm(write);
  otherBase.usage.mnemic.totalTokens = "42";
  const replay = {
    ...read,
    usage: base.usage,
    pricingRevision: base.pricingRevision,
    sdkCoverage: "complete",
  };
  const table = await compareMemoryBenchmarkMatrix([
    otherBase,
    base,
    incomplete,
    reinforce,
    replay,
  ]);
  expect(table.groups[0]!.variants[0]).toMatchObject({
    flag: "memory_gate",
    variant: { metering: { sdkCoverage: "incomplete" } },
    usageDelta: { totalTokens: null, estimatedCost: null },
  });
  expect(table.groups[0]!.variants[1]).not.toHaveProperty("usageDelta");
  expect(table.groups[1]!.variants[0]).toMatchObject({
    flag: "read_time_resolution",
    usageDelta: { totalTokens: "9007199254740951" },
  });
});

it("scores all Mnemic questions even when full context overflows and orients effect by enabled state", async () => {
  const { control, variant } = await ablation(4);
  for (const side of [variant.run, variant.review]) {
    side.mnemic.mnemicFlagsSnapshot.revision++;
    side.modelCallBudget!.used--;
  }
  variant.review.mnemic.writes.pop();
  const revised = variant.review.mnemic.rows[1]!.annotation;
  revised.observed = "correct";
  revised.recalledFactIds = ["database-replacement"];
  variant.usage.mnemic.totalTokens = "7";
  const report = compareMemoryBenchmarkAblation({ control, variant });
  expect(report).not.toHaveProperty("selectionExposure");
  expect(report).toMatchObject({
    flag: "memory_gate",
    settings: { seed: 12, questionIds: [before, after], inputTokenBudget: 4, modelCallLimit: 60 },
    control: {
      flagsSnapshot: control.run.mnemic.mnemicFlagsSnapshot,
      usage: control.usage.mnemic,
      callsUsed: 33,
    },
    variant: {
      flagsSnapshot: variant.run.mnemic.mnemicFlagsSnapshot,
      usage: variant.usage.mnemic,
      callsUsed: 32,
    },
    metrics: {
      writePrecision: {
        control: { numerator: 1, denominator: 2, value: 0.5 },
        variant: { numerator: 1, denominator: 1, value: 1 },
        deltaPercentagePoints: 50,
        contributionPercentagePoints: -50,
      },
      noiseRate: { deltaPercentagePoints: -50, contributionPercentagePoints: -50 },
      conflictResolutionAccuracy: {
        variant: { numerator: 2, denominator: 2 },
        deltaPercentagePoints: 50,
        contributionPercentagePoints: -50,
      },
      temporalAccuracy: {
        control: { denominator: 0, value: null },
        deltaPercentagePoints: null,
        contributionPercentagePoints: null,
      },
      staleRecallRate: { deltaPercentagePoints: -50, contributionPercentagePoints: -50 },
      abstentionAccuracy: { deltaPercentagePoints: 0, contributionPercentagePoints: 0 },
    },
  });
  const reverse = compareMemoryBenchmarkAblation({ control: variant, variant: control });
  expect(reverse.metrics.writePrecision).toMatchObject({
    deltaPercentagePoints: -50,
    contributionPercentagePoints: -50,
  });
  expect(reverse.metrics.noiseRate).toMatchObject({
    deltaPercentagePoints: 50,
    contributionPercentagePoints: -50,
  });
  expect(JSON.stringify(report)).not.toMatch(
    /PRIVATE|PostgreSQL|SQLite|write-1|traceId|projectId|sourceEvidenceIds/,
  );
});

it("leaves one-sided missing metrics and usage unknown while scoring other fields", async () => {
  const { control, variant } = await ablation();
  variant.review.mnemic.writes = [];
  for (const row of variant.review.mnemic.rows) {
    row.annotation.recalledFactIds = [];
    row.annotation.observed = "abstain";
  }
  const report = compareMemoryBenchmarkAblation({
    control,
    variant: { run: variant.run, review: variant.review },
  });
  expect(report.variant.usage).toEqual({ totalTokens: null, estimatedCost: null });
  for (const key of ["writePrecision", "noiseRate", "staleRecallRate"] as const) {
    expect(report.metrics[key]).toMatchObject({
      variant: { denominator: 0, value: null },
      deltaPercentagePoints: null,
      contributionPercentagePoints: null,
    });
  }
  expect(report.metrics.abstentionAccuracy.contributionPercentagePoints).toBe(100);
});

it.each([
  "memory_gate",
  "authority_resolution",
  "retrieval_vector",
  "retrieval_entity",
  "retrieval_keyword",
  "retrieval_time",
  "read_time_reinforcement",
] as const)("accepts a single effective %s change", async (flag) => {
  const control = await graded();
  const variant = await graded();
  toggle(variant, flag);
  expect(compareMemoryBenchmarkAblation({ control, variant }).flag).toBe(flag);
});

it("counts repeated version selections within each arm without exposing the selected IDs", async () => {
  const control = await graded();
  const variant = await graded();
  toggle(control, "read_time_reinforcement");
  const first = control.run.mnemic.rows[0]!;
  const version = "abcdef01-2345-4789-abcd-ef0123456789";
  for (const side of [control.run, control.review]) {
    side.mnemic.rows[0]!.beliefVersionIds[0] = version;
    const next = side.mnemic.rows[1]!;
    next.beliefVersionIds.push("ABCDEF01-2345-4789-ABCD-EF0123456789");
    next.sourceEvidenceIds.push(first.sourceEvidenceIds[0]!);
  }
  control.review.mnemic.rows[1]!.sourceMessages.push(
    control.review.mnemic.rows[0]!.sourceMessages[0]!,
  );
  for (const row of variant.run.mnemic.rows) {
    Object.assign(row, { retrievalAbstained: true, beliefVersionIds: [], sourceEvidenceIds: [] });
  }
  for (const row of variant.review.mnemic.rows) {
    Object.assign(row, {
      retrievalAbstained: true,
      beliefVersionIds: [],
      sourceEvidenceIds: [],
      sourceMessages: [],
    });
    row.annotation.recalledFactIds = [];
    row.annotation.observed = "abstain";
  }
  const result = command("compare-memory-benchmark-ablation", { control, variant });
  expect(result.status).toBe(0);
  expect(JSON.parse(result.stdout).selectionExposure).toEqual({
    control: { questionsWithSelections: 2, versionSelections: 3, repeatVersionSelections: 1 },
    variant: { questionsWithSelections: 0, versionSelections: 0, repeatVersionSelections: 0 },
  });
  expect(result.stdout.toLowerCase()).not.toContain(version);
});

type Arm = Graded["run"] | Graded["review"];
it.each<[string, (side: Arm, control: Graded) => void, string]>([
  [
    "unchanged flags",
    (side) => {
      side.mnemic.mnemicFlagsSnapshot.flags.memory_gate = true;
    },
    "INVALID_BENCHMARK_ABLATION_FLAG",
  ],
  [
    "two flags",
    (side) => {
      side.mnemic.mnemicFlagsSnapshot.flags.retrieval_time = true;
    },
    "INVALID_BENCHMARK_ABLATION_FLAG",
  ],
  [
    "extraction model",
    (side) => (side.mnemic.extractionModel = "other"),
    "MISMATCHED_BENCHMARK_SETTINGS",
  ],
  ["limit", (side) => side.modelCallBudget!.limit++, "MISMATCHED_BENCHMARK_SETTINGS"],
  ["seed", (side) => (side.mnemic.seed = side.suite.seed = 13), "MISMATCHED_BENCHMARK_SETTINGS"],
  [
    "model",
    (side) => (side.mnemic.generationModel = side.suite.generationModel = "other"),
    "MISMATCHED_BENCHMARK_SETTINGS",
  ],
  [
    "mem0",
    (side) => (side.suite.mem0ClassificationModel = "other"),
    "MISMATCHED_BENCHMARK_SETTINGS",
  ],
  [
    "project",
    (side, control) => {
      for (const row of side.mnemic.rows)
        row.projectId = control.run.mnemic.rows[0]!.projectId.toUpperCase();
    },
    "REUSED_BENCHMARK_REPLAY",
  ],
  [
    "trace",
    (side, control) =>
      (side.mnemic.rows[0]!.traceId = control.run.mnemic.rows[1]!.traceId.toUpperCase()),
    "REUSED_BENCHMARK_REPLAY",
  ],
])("rejects incompatible ablation input: %s", async (_, edit, reason) => {
  const { control, variant } = await ablation();
  for (const side of [variant.run, variant.review]) edit(side, control);
  expect(() => buildMemoryBenchmarkBundle(variant)).not.toThrow();
  expect(() => compareMemoryBenchmarkAblation({ control, variant })).toThrow(reason);
});

it.each([
  ["question set", 5, [before]],
  ["token budget", 4, [before, after]],
] as const)("requires a matching %s", async (_, budget, ids) => {
  const control = await graded();
  const variant = await graded(budget, [...ids]);
  toggle(variant, "memory_gate");
  expect(() => buildMemoryBenchmarkBundle(variant)).not.toThrow();
  expect(() => compareMemoryBenchmarkAblation({ control, variant })).toThrow(
    "MISMATCHED_BENCHMARK_SETTINGS",
  );
});

it.each<[string, (data: Graded) => void]>([
  ["review", (data) => (data.review.mnemic.rows[0]!.question.text = "altered")],
  ["usage", (data) => (data.usage.mnemic.totalTokens = "-5")],
])("revalidates the complete %s before comparing", async (_, edit) => {
  const pair = await ablation();
  edit(pair.variant);
  expect(() => compareMemoryBenchmarkAblation(pair)).toThrow();
});

it("emits the ablation report from stdin and suppresses invalid payloads", async () => {
  const inputs = await ablation();
  const ok = command("compare-memory-benchmark-ablation", inputs);
  expect(ok.status).toBe(0);
  expect(ok.stderr).toBe("");
  expect(JSON.parse(ok.stdout)).toEqual(compareMemoryBenchmarkAblation(inputs));
  const bad = command("compare-memory-benchmark-ablation", { ...inputs, extra: "PRIVATE" });
  expect(bad.status).toBe(1);
  expect(bad.stdout).toBe("");
  expect(bad.stderr).toBe("INVALID_MEMORY_BENCHMARK_ABLATION\n");
});

const matrixCli = "compare-memory-benchmark-matrix";
const lineLimit = 8 * 1024 * 1024;

it("reads UTF-8 JSONL with an inclusive per-submission byte limit and an optional final newline", async () => {
  const { control, variant } = await ablation();
  for (const side of [control.run, control.review])
    Object.assign(side.mnemic.rows[0]!, { answer: "PRIVATE 内容" });
  const json = JSON.stringify(control);
  const line = json + " ".repeat(lineLimit - Buffer.byteLength(json));
  const input = line + "\n" + JSON.stringify(variant);
  const result = rawCommand(matrixCli, input);
  expect(result.status).toBe(0);
  expect(result.stderr).toBe("");
  expect(result.stdout).toBe(
    JSON.stringify(await compareMemoryBenchmarkMatrix([control, variant])) + "\n",
  );
  expect(result.stdout).not.toContain("PRIVATE");
  const over = rawCommand(matrixCli, " " + input);
  expect(over.status).toBe(1);
  expect(over.stdout).toBe("");
  expect(over.stderr).toBe("INVALID_MEMORY_BENCHMARK_MATRIX\n");
});

it("discards the whole report on a bad final line, malformed UTF-8, blank record or extra argument", async () => {
  const { control, variant } = await ablation();
  const valid = JSON.stringify(control) + "\r\n" + JSON.stringify(variant) + "\r\n";
  const extra = await graded();
  toggle(extra, "retrieval_keyword");
  const malformed = Buffer.from(JSON.stringify(extra));
  // Corrupt identical bytes in the run and the review. Lossy decoding would still match.
  for (
    let pos = malformed.indexOf("PRIVATE");
    pos >= 0;
    pos = malformed.indexOf("PRIVATE", pos + 1)
  )
    malformed[pos] = 0xff;
  expect(rawCommand(matrixCli, valid + malformed.toString("utf8")).status).toBe(0);
  for (const suffix of ["{PRIVATE", "\n", JSON.stringify(variant), malformed]) {
    const result = rawCommand(matrixCli, Buffer.concat([Buffer.from(valid), Buffer.from(suffix)]));
    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe("INVALID_MEMORY_BENCHMARK_MATRIX\n");
  }
  expect(rawCommand(matrixCli, valid).status).toBe(0);
  const bad = rawCommand(matrixCli, valid, ["PRIVATE"]);
  expect(bad.status).toBe(1);
  expect(bad.stdout).toBe("");
  expect(bad.stderr).toBe("INVALID_MEMORY_BENCHMARK_MATRIX\n");
}, 15000);

async function matrixArms() {
  const { control, variant: gate } = await ablation();
  const reinforce = await graded();
  toggle(reinforce, "read_time_reinforcement");
  const { control: write, variant: read } = await resolutionPair();
  for (const side of [write.run, write.review]) {
    Object.assign(side.mnemic, { resolutionProfile: "rrf-v1" });
    side.mnemic.mnemicFlagsSnapshot.revision++;
  }
  return { control, gate, reinforce, write, read };
}

it("groups contributions by matched control and keeps exact pair metrics in stable flag order", async () => {
  const { control, gate, reinforce, write, read } = await matrixArms();
  gate.review.mnemic.writes.pop();
  reinforce.review.mnemic.writes.pop();
  const report = await compareMemoryBenchmarkMatrix([write, control, reinforce, read, gate]);
  expect(report).toEqual(
    await compareMemoryBenchmarkMatrix([control, gate, reinforce, write, read]),
  );
  expect(report).toMatchObject({
    schemaVersion: 1,
    settings: { questionIds: [before, after], seed: 12 },
    missingFlags: [
      "retrieval_vector",
      "retrieval_keyword",
      "retrieval_entity",
      "retrieval_time",
      "decay",
      "reranker",
      "authority_resolution",
    ],
    unsupportedFlags: [],
    groups: [
      {
        profile: "default",
        control: { usage: control.usage.mnemic },
        variants: [
          { flag: "memory_gate", metrics: { noiseRate: { contributionPercentagePoints: -50 } } },
          {
            flag: "read_time_reinforcement",
            selectionExposure: { variant: { versionSelections: 2 } },
            metrics: { noiseRate: { contributionPercentagePoints: 50 } },
          },
        ],
      },
      {
        profile: "rrf-v1",
        control: { flagsSnapshot: { revision: 5 } },
        variants: [{ flag: "read_time_resolution", variant: { usage: { totalTokens: null } } }],
      },
    ],
  });
  expect(report.settings).not.toHaveProperty("resolutionProfile");
  for (const [index, group] of report.groups.entries()) {
    const base = index === 0 ? control : write;
    const arms = index === 0 ? [gate, reinforce] : [read];
    for (const [i, row] of group.variants.entries()) {
      const pair = compareMemoryBenchmarkAblation({ control: base, variant: arms[i] });
      expect({ ...row, control: group.control, schemaVersion: 1, settings: pair.settings }).toEqual(
        pair,
      );
    }
  }
  expect(JSON.stringify(report)).not.toMatch(
    /PRIVATE|PostgreSQL|SQLite|write-1|traceId|projectId|sourceEvidenceIds|observationId/,
  );
});

function scoredArm(arm: Graded, providerId = randomUUID()) {
  toggle(arm, "reranker");
  for (const side of [arm.run, arm.review]) {
    Object.assign(side.mnemic, {
      resolutionProfile: "rrf-v1",
      rerankerProfile: { providerId, revision: 0, model: "Qwen/Qwen3-Reranker-0.6B" },
    });
  }
  return arm;
}

it.each(["profile", "budget", "disabled", "model", "secret"])(
  "rejects inconsistent Score metadata (%s)",
  async (kind) => {
    const { run } = scoredArm(await graded());
    if (kind === "profile") Reflect.deleteProperty(run.mnemic, "resolutionProfile");
    if (kind === "budget") Reflect.deleteProperty(run, "modelCallBudget");
    if (kind === "disabled") run.mnemic.mnemicFlagsSnapshot.flags.reranker = false;
    if (kind === "model" || kind === "secret")
      Object.assign(Reflect.get(run.mnemic, "rerankerProfile"), { [kind]: "PRIVATE" });
    expect(() => prepareMemoryBenchmarkReview(run)).toThrow();
  },
);

it("rejects changing Score providers while testing a different switch", async () => {
  const a = scoredArm(await graded()),
    b = scoredArm(await graded());
  toggle(b, "memory_gate");
  expect(() => compareMemoryBenchmarkAblation({ control: a, variant: b })).toThrow(
    "MISMATCHED_BENCHMARK_SETTINGS",
  );
});

it("requires a Score admission per non-abstaining probe even without itemized receipts", async () => {
  const arm = scoredArm(await graded());
  // 12 answers, 5 vector calls, 11 Mem0 calls, 3 extractions and 2 Score calls.
  expect(buildMemoryBenchmarkReport(arm).callsUsed).toBe(33);
  for (const side of [arm.run, arm.review]) side.modelCallBudget!.used = 32;
  expect(() => buildMemoryBenchmarkReport(arm)).toThrow("INCONSISTENT_BENCHMARK_METERING");
});

it("measures all ten supported flags once without filling in unavailable metrics", async () => {
  const { control, gate, reinforce, write, read } = await matrixArms();
  const reranked = scoredArm(await graded());
  const decay = await graded();
  toggle(decay, "decay");
  for (const side of [decay.run, decay.review]) {
    Object.assign(side.mnemic, { resolutionProfile: "rrf-v1", decayProfile: "idle-30d-v1" });
  }
  const variants = [];
  for (const flag of [
    "retrieval_keyword",
    "retrieval_time",
    "retrieval_vector",
    "authority_resolution",
    "retrieval_entity",
  ] as const) {
    const arm = await graded();
    toggle(arm, flag);
    variants.push(arm);
  }
  const report = await compareMemoryBenchmarkMatrix([
    control,
    ...variants,
    gate,
    reinforce,
    write,
    read,
    decay,
    reranked,
  ]);
  expect(report.missingFlags).toEqual([]);
  expect(report.groups.flatMap((group) => group.variants)).toHaveLength(10);
  expect(report.groups[1]!.variants[1]).toMatchObject({
    flag: "reranker",
    variant: { rerankerProfile: { revision: 0 }, rerankCalls: 2 },
  });
  expect(report.groups[1]!.control).not.toHaveProperty("rerankerProfile");
  expect(report.groups[1]!.variants[0]).toMatchObject({
    flag: "decay",
    variant: { decayProfile: "idle-30d-v1" },
  });
  expect(report.groups[1]!.control).not.toHaveProperty("decayProfile");
  expect(report.settings).not.toHaveProperty("decayProfile");
  expect(compareMemoryBenchmarkAblation({ control: decay, variant: write })).toMatchObject({
    flag: "decay",
    control: { decayProfile: "idle-30d-v1" },
  });
  expect(
    report.groups[0]!.variants[0]!.metrics.temporalAccuracy.contributionPercentagePoints,
  ).toBeNull();
});

it.each(["projectId", "traceId"] as const)(
  "rejects a shared %s even between two non-control arms",
  async (key) => {
    const { control, gate, reinforce } = await matrixArms();
    for (const side of [reinforce.run, reinforce.review]) {
      for (const [i, row] of side.mnemic.rows.entries())
        row[key] = gate.run.mnemic.rows[i]![key].toUpperCase();
    }
    await expect(compareMemoryBenchmarkMatrix([control, gate, reinforce])).rejects.toThrow(
      "REUSED_BENCHMARK_REPLAY",
    );
  },
);

it("rejects mismatched settings, reused projects and different control flags across profiles", async () => {
  const { control, gate, write, read } = await matrixArms();
  const mismatched = await ablation(4);
  await expect(
    compareMemoryBenchmarkMatrix([mismatched.control, mismatched.variant, write, read]),
  ).rejects.toThrow("MISMATCHED_BENCHMARK_SETTINGS");
  await expect(compareMemoryBenchmarkMatrix([gate, control, write, read])).rejects.toThrow(
    "MISMATCHED_BENCHMARK_CONTROL",
  );
  for (const side of [write.run, write.review]) {
    for (const row of side.mnemic.rows) row.projectId = gate.run.mnemic.rows[0]!.projectId;
  }
  await expect(compareMemoryBenchmarkMatrix([control, gate, write, read])).rejects.toThrow(
    "REUSED_BENCHMARK_REPLAY",
  );
});

it("rejects empty or incomplete groups, duplicate switches, compound changes and forged grades", async () => {
  const { control, gate, reinforce, write, read } = await matrixArms();
  for (const set of [[], [control], [control, gate, write], [write, read, control]])
    await expect(compareMemoryBenchmarkMatrix(set)).rejects.toThrow("INCOMPLETE_BENCHMARK_MATRIX");
  const duplicate = (await ablation()).variant;
  await expect(compareMemoryBenchmarkMatrix([control, gate, duplicate])).rejects.toThrow(
    "DUPLICATE_BENCHMARK_FLAG",
  );
  for (const side of [duplicate.run, duplicate.review])
    Object.assign(side.mnemic, { resolutionProfile: "rrf-v1" });
  await expect(compareMemoryBenchmarkMatrix([control, gate, write, duplicate])).rejects.toThrow(
    "DUPLICATE_BENCHMARK_FLAG",
  );
  toggle(reinforce, "memory_gate");
  await expect(compareMemoryBenchmarkMatrix([control, gate, reinforce])).rejects.toThrow(
    "INVALID_BENCHMARK_ABLATION_FLAG",
  );
  read.review.mnemic.rows[0]!.sourceMessages = [];
  await expect(compareMemoryBenchmarkMatrix([control, gate, write, read])).rejects.toThrow(
    "BENCHMARK_REVIEW_MISMATCH",
  );
});

it("retains the token counter in benchmark settings and verifies the review copy", async () => {
  const { control, variant } = await ablation();
  for (const arm of [control, variant]) {
    Object.assign(arm.run, { tokenCounter });
    Object.assign(arm.review, { tokenCounter });
  }
  expect(buildMemoryBenchmarkReport(control).settings).toHaveProperty("tokenCounter", tokenCounter);
  expect(compareMemoryBenchmarkAblation({ control, variant }).settings).toHaveProperty(
    "tokenCounter",
    tokenCounter,
  );
  expect((await compareMemoryBenchmarkMatrix([control, variant])).settings).toHaveProperty(
    "tokenCounter",
    tokenCounter,
  );
  Object.assign(control.review, { tokenCounter: { ...tokenCounter, replyTokens: 0 } });
  expect(() => buildMemoryBenchmarkReport(control)).toThrow("BENCHMARK_REVIEW_MISMATCH");
});

it.each([
  null,
  { replyTokens: 4 },
  { perMessageTokens: 0 },
  { tokenizerSha256: "c".repeat(64) },
  { tokenizerConfigSha256: "d".repeat(64) },
])("rejects unmatched benchmark token counters %#", async (change) => {
  const { control, variant } = await ablation();
  for (const target of [control.run, control.review]) Object.assign(target, { tokenCounter });
  if (change) {
    for (const target of [variant.run, variant.review])
      Object.assign(target, { tokenCounter: { ...tokenCounter, ...change } });
  }
  expect(() => compareMemoryBenchmarkAblation({ control, variant })).toThrow(
    "MISMATCHED_BENCHMARK_SETTINGS",
  );
  await expect(compareMemoryBenchmarkMatrix([control, variant])).rejects.toThrow(
    "MISMATCHED_BENCHMARK_SETTINGS",
  );
});

it.each([
  { algorithm: "unknown" },
  { tokenizerSha256: "a".repeat(63) },
  { tokenizerConfigSha256: "g".repeat(64) },
  { perMessageTokens: -1 },
  { replyTokens: 2 ** 31 },
  { replyTokens: 1.5 },
  { tokenizerFile: "private" },
])("rejects a malformed token counter %#", async (change) => {
  const run = await fixture();
  expect(() =>
    prepareMemoryBenchmarkReview({ ...run, tokenCounter: { ...tokenCounter, ...change } }),
  ).toThrow();
});

it("carries missing-rate sensitivity through the reviewed benchmark CLI without exposing grades", async () => {
  const submission = await graded();
  const result = command("report-memory-benchmark", submission);
  expect(result.status).toBe(0);
  const { scale } = JSON.parse(result.stdout);
  expect(scale.quality).toMatchObject({
    status: "insufficient-data",
    baselineMethod: "full-context",
    sensitivity: {
      scoreRanges: [
        { method: "mnemic", minPercent: 300 / 6, maxPercent: 400 / 6 },
        { method: "full-context", minPercent: 0, maxPercent: 400 / 6 },
      ],
      comparisonPercentagePoints: { min: 0, max: 400 / 6 },
      shortfallPercentagePoints: { min: 0, max: 370 / 6 },
    },
  });
  expect(result.stdout).not.toMatch(/PRIVATE|PostgreSQL|database-initial|write-1|traceId/);
});
