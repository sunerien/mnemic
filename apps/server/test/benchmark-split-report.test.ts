import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_FEATURE_FLAGS } from "@mnemic/shared/flags";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { runMemoryBaselineSuite } from "../scripts/context-baselines.js";
import { loadEvaluationCounter } from "../scripts/evaluation-counter.js";
import {
  buildMemoryBenchmarkReport,
  prepareMemoryBenchmarkReview,
} from "../scripts/memory-benchmark-review.js";
import { writeBudgetTokenizerFixture } from "./fixtures/budget-tokenizer.js";

const before = "database-before-correction";
const after = "database-after-correction";
const common = {
  generationModel: "offline-answer",
  embeddingModel: "offline-embedding",
  inputTokenBudget: 76,
  seed: 12,
};
const settings = {
  ...common,
  mem0ExtractionModel: "facts",
  mem0ClassificationModel: "classify",
  windowSessionCount: 1,
  topK: 1,
  candidateLimit: 2,
};
const options = {
  ...settings,
  extractionModel: "extract",
  questionIds: [after, before],
  maxModelCalls: 100,
};
let dir: string;
function command(script: string, input: unknown[], args: string[] = []) {
  return spawnSync(process.execPath, ["--import", "tsx", "scripts/" + script + ".ts", ...args], {
    cwd: fileURLToPath(new URL("..", import.meta.url)),
    input: input.map((record) => JSON.stringify(record)).join("\n"),
    encoding: "utf8",
    env: { ...process.env, DATABASE_URL: "unusable" },
  });
}

function plan(overrides: Record<string, unknown> = {}) {
  const result = command(
    "plan-memory-benchmark",
    [{ options: { ...options, ...overrides } }],
    ["--split-context"],
  );
  expect(result.status, result.stderr).toBe(0);
  return JSON.parse(result.stdout);
}

async function graded(questionId: string, limit: number, facts = ["PRIVATE FACT"], topK = 1) {
  const counter = loadEvaluationCounter(common.generationModel);
  const suite = await runMemoryBaselineSuite(
    { ...settings, topK, questionIds: [questionId] },
    {
      countInputTokens: counter.countInputTokens,
      answer: () => "PRIVATE BASELINE",
      embed: () => [1, 0],
      extract: () => facts,
      classify: () => ({ operation: "ADD" }),
    },
  );
  const run = {
    suite,
    tokenCounter: counter.tokenCounter,
    modelCallBudget: { limit, used: 30 },
    mnemic: {
      ...common,
      method: "mnemic",
      schemaVersion: 1,
      datasetId: suite.datasetId,
      extractionModel: options.extractionModel,
      mnemicFlagsSnapshot: {
        schema_version: 1,
        revision: limit,
        flags: { ...DEFAULT_FEATURE_FLAGS },
      },
      rows: [
        {
          questionId,
          projectId: randomUUID().toLowerCase(),
          traceId: randomUUID().toLowerCase(),
          untilSessionId: questionId === before ? "database-proposal" : "database-correction",
          beliefVersionIds: [],
          sourceEvidenceIds: [],
          retrievalAbstained: true,
          status: "answered",
          inputTokens: 4,
          answer: "PRIVATE MNEMIC",
        },
      ],
    },
  };
  const draft = prepareMemoryBenchmarkReview(run);
  const review = {
    ...draft,
    mnemic: {
      ...draft.mnemic,
      writes: [],
      rows: draft.mnemic.rows.map((row) => ({
        ...row,
        annotation: { ...row.annotation, observed: "abstain", recalledFactIds: [] },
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
  return {
    run,
    review,
    usage: { mnemic: { totalTokens: "9007199254740993", estimatedCost: null } },
  };
}

let split: ReturnType<typeof plan>;
let fit: Awaited<ReturnType<typeof graded>>;
let overflow: typeof fit;
const script = "report-memory-benchmark-split";
beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "mnemic-split-report-"));
  vi.stubEnv(
    "MNEMIC_EVAL_TOKENIZER_JSON",
    JSON.stringify({
      ...writeBudgetTokenizerFixture(dir),
      modelId: common.generationModel,
      perMessageTokens: 3,
      replyTokens: 2,
    }),
  );
  split = plan();
  fit = await graded(before, 40);
  overflow = await graded(after, 70);
  expect(buildMemoryBenchmarkReport(fit).scale.regime).toBe("fits");
  expect(buildMemoryBenchmarkReport(overflow).scale.regime).toBe("overflows");
});
afterAll(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

it("replays the saved split and retains both independent scale decisions, usage and cap overrun", () => {
  const out = command(script, [split, fit, overflow]);
  expect(out.status, out.stderr).toBe(0);
  expect(out.stderr).toBe("");
  expect(out.stdout).not.toMatch(/PRIVATE|PostgreSQL|unusable|tokenizer\.json/);
  expect(JSON.parse(out.stdout)).toEqual({
    schemaVersion: 1,
    questionIds: [before, after],
    modelCalls: { plannedLimit: 100, allocated: "110", used: "60" },
    fit: buildMemoryBenchmarkReport(fit),
    overflow: buildMemoryBenchmarkReport(overflow),
  });
});

it("does not treat an unmetered cohort as zero calls", () => {
  const partial = structuredClone(fit);
  for (const record of [partial.run, partial.review])
    Reflect.deleteProperty(record, "modelCallBudget");
  const out = command(script, [split, partial, overflow]);
  expect(out.status, out.stderr).toBe(0);
  expect(JSON.parse(out.stdout).modelCalls).toEqual({
    plannedLimit: 100,
    allocated: null,
    used: null,
  });
});

function reject(records: unknown[], args: string[] = []) {
  const out = command(script, records, args);
  expect(out.status).toBe(1);
  expect(out.stdout).toBe("");
  expect(out.stderr).toBe("INVALID_MEMORY_BENCHMARK_SPLIT_REPORT\n");
}

it("requires exactly the plan and two complete submissions in fit/overflow order", () => {
  reject([split, fit]);
  reject([split, fit, overflow, "PRIVATE"]);
  reject([split, overflow, fit]);
  reject([split, fit, fit]);
  reject([split, fit, overflow], ["--csv"]);
});

it("rejects incomplete coverage, one-sided plans and edited split output", () => {
  reject([plan({ questionIds: [before, after, "database-unrecorded"] }), fit, overflow]);
  reject([plan({ questionIds: [before] }), fit, overflow]);
  const altered = structuredClone(split);
  altered.fullContext.prompts[0].inputTokens--;
  reject([altered, fit, overflow]);
});

it.each(["projectId", "traceId"] as const)(
  "rejects recycled %s across replays even with different UUID case",
  (key) => {
    const altered = structuredClone(overflow);
    const reused = fit.run.mnemic.rows[0]![key].toUpperCase();
    altered.run.mnemic.rows[0]![key] = reused;
    altered.review.mnemic.rows[0]![key] = reused;
    buildMemoryBenchmarkReport(altered);
    reject([split, fit, altered]);
  },
);

it.each([
  { seed: 99 },
  { extractionModel: "other" },
  { inputTokenBudget: 85 },
  { topK: 2 },
  { resolutionExperiment: "write" },
  { mnemicFlagOverrides: { memory_gate: false } },
])("matches settings against the original plan %j", (changes) => {
  reject([plan(changes), fit, overflow]);
});

it("keeps exact combined call counts beyond safe integer precision", () => {
  const groups = structuredClone([fit, overflow]);
  for (const [i, group] of groups.entries()) {
    for (const record of [group.run, group.review]) {
      record.modelCallBudget = {
        limit: Number.MAX_SAFE_INTEGER - i,
        used: Number.MAX_SAFE_INTEGER - i,
      };
    }
  }
  const out = command(script, [split, ...groups]);
  expect(out.status, out.stderr).toBe(0);
  expect(JSON.parse(out.stdout).modelCalls).toEqual({
    plannedLimit: 100,
    allocated: "18014398509481981",
    used: "18014398509481981",
  });
});

it("rejects a reported call count below the cohort minimum", () => {
  const altered = structuredClone(overflow);
  for (const record of [altered.run, altered.review])
    record.modelCallBudget!.used = split.fullContext.overflow.minimumCalls - 1;
  buildMemoryBenchmarkReport(altered);
  reject([split, fit, altered]);
});

it("matches the enabled reranker's identity and revision across independent projects", () => {
  const planned = plan({ resolutionExperiment: "write", mnemicFlagOverrides: { reranker: true } });
  const providerId = randomUUID();
  function withScore(group: typeof fit, revision: number) {
    const copy = structuredClone(group);
    for (const record of [copy.run, copy.review]) {
      record.mnemic.mnemicFlagsSnapshot.flags.reranker = true;
      Object.assign(record.mnemic, {
        resolutionProfile: "rrf-v1",
        rerankerProfile: { providerId, revision, model: "Qwen/Qwen3-Reranker-0.6B" },
      });
    }
    buildMemoryBenchmarkReport(copy);
    return copy;
  }
  const first = withScore(fit, 1);
  const out = command(script, [planned, first, withScore(overflow, 1)]);
  expect(out.status, out.stderr).toBe(0);
  reject([planned, first, withScore(overflow, 2)]);
});

it.each(["count", "tokenizer", "flags", "grade"])(
  "fails atomically on a late %s mismatch",
  (kind) => {
    const altered = structuredClone(overflow);
    if (kind === "grade") Object.assign(altered.review.mnemic.rows[0]!, { answer: "PRIVATE EDIT" });
    else {
      for (const record of [altered.run, altered.review]) {
        if (kind === "count")
          record.suite.rows.find((row) => row.baseline === "full-context")!.inputTokens++;
        if (kind === "tokenizer") record.tokenCounter!.replyTokens++;
        if (kind === "flags") record.mnemic.mnemicFlagsSnapshot.flags.memory_gate = false;
      }
      buildMemoryBenchmarkReport(altered);
    }
    reject([split, fit, altered]);
  },
);

const single = "report-memory-benchmark";
const verify = "--verify-context";

function rejectSingle(submission: unknown, args = [verify]) {
  const out = command(single, [submission], args);
  expect(out.status).toBe(1);
  expect(out.stdout).toBe("");
  expect(out.stderr).toBe("INVALID_MEMORY_BENCHMARK_REPORT\n");
}

it.each(["no-memory", "sliding-window", "vector-memory", "mem0-style", "full-context"])(
  "recounts %s even when both files agree and the answer status stays valid",
  (baseline) => {
    const altered = structuredClone(overflow);
    for (const record of [altered.run, altered.review]) {
      record.suite.rows.find((row) => row.baseline === baseline)!.inputTokens++;
    }
    // Ordinary reports check structural consistency without local tokenizer assets.
    buildMemoryBenchmarkReport(altered);
    reject([split, fit, altered]);
    rejectSingle(altered);
    rejectSingle(altered, ["--csv", verify]);
  },
);

it.each([
  { facts: [], topK: 1 },
  { facts: ["PRIVATE one", "PRIVATE two longer"], topK: 2 },
])(
  "verifies selected memories independently of source session count ($topK)",
  async ({ facts, topK }) => {
    const submission = await graded(after, 70, facts, topK);
    const rows = submission.review.suite.rows;
    const mem0 = rows.find((row) => row.baseline === "mem0-style")!;
    expect(mem0.memories).toHaveLength(facts.length);
    expect(mem0.sourceSessions).toHaveLength(facts.length ? 1 : 0);
    const fixed = rows.find((row) => row.baseline === "no-memory")!.inputTokens;
    // Three framing tokens and one role per memory. The two facts contain five words.
    expect(mem0.inputTokens).toBe(fixed + (facts.length ? 13 : 0));
    const out = command(single, [submission], [verify]);
    expect(out.status, out.stderr).toBe(0);
    expect(out.stderr).toBe("");
    expect(out.stdout).not.toMatch(/PRIVATE|tokenizer\.json/);
    expect(JSON.parse(out.stdout)).toEqual(buildMemoryBenchmarkReport(submission));
  },
);

it("preserves CSV bytes in either switch order and rejects repeats", () => {
  const plain = command(single, [fit], ["--csv"]);
  expect(plain.status, plain.stderr).toBe(0);
  for (const args of [
    [verify, "--csv"],
    ["--csv", verify],
  ]) {
    const checked = command(single, [fit], args);
    expect(checked.status, checked.stderr).toBe(0);
    expect(checked.stdout).toBe(plain.stdout);
  }
  rejectSingle(fit, [verify, verify]);
  rejectSingle(fit, [verify, "--csv", "--csv"]);
  rejectSingle(fit, [verify, "--unknown"]);
});

it.each(["missing", "assets", "framing"])("requires the recorded local counter (%s)", (kind) => {
  const altered = structuredClone(fit);
  for (const record of [altered.run, altered.review]) {
    if (kind === "missing") Reflect.deleteProperty(record, "tokenCounter");
    if (kind === "assets") record.tokenCounter!.tokenizerConfigSha256 = "a".repeat(64);
    if (kind === "framing") record.tokenCounter!.perMessageTokens++;
  }
  buildMemoryBenchmarkReport(altered);
  rejectSingle(altered);
});

it("reads local assets only on explicit verification for a single submission", () => {
  const prev = process.env.MNEMIC_EVAL_TOKENIZER_JSON;
  try {
    process.env.MNEMIC_EVAL_TOKENIZER_JSON = "PRIVATE invalid";
    const ordinary = command(single, [fit]);
    expect(ordinary.status, ordinary.stderr).toBe(0);
    expect(JSON.parse(ordinary.stdout)).toEqual(buildMemoryBenchmarkReport(fit));
    rejectSingle(fit);
  } finally {
    process.env.MNEMIC_EVAL_TOKENIZER_JSON = prev;
  }
});
