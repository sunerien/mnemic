import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { DEFAULT_FEATURE_FLAGS } from "@mnemic/shared/flags";
import { expect, it } from "vitest";
import { buildMemorySurvivalDataset } from "../scripts/memory-survival-dataset.js";
import { scoreSurvivalBatch } from "../scripts/survival-batch.js";
import { scoreSurvivalPair } from "../scripts/survival-pair-scoring.js";

const { datasetId, projects } = buildMemorySurvivalDataset();

function uuid(n: number) {
  return "01956fd4-265a-76f0-9afa-" + String(n).padStart(12, "0");
}

function submission(index: number, from = 0, to = 9) {
  const questions = projects[index]!.questions.slice(from, to);
  const rows = questions.map(({ id, untilSessionId }, offset) => {
    const result = {
      questionId: id,
      status: "answered",
      inputTokens: 15,
      answer: "private-answer",
    };
    return {
      questionId: id,
      mnemic: {
        ...result,
        untilSessionId,
        projectId: uuid(index),
        traceId: uuid(100 + 10 * index + from + offset),
        beliefVersionIds: [] as string[],
        sourceEvidenceIds: [] as string[],
      },
      vectorMemory: { ...result, baseline: "vector-memory", sessionIds: [] as string[] },
    };
  });
  return {
    pair: {
      schemaVersion: 1,
      datasetId,
      generationModel: "offline-answer",
      embeddingModel: "offline-embed",
      extractionModel: "offline-extract",
      seed: 12,
      inputTokenBudget: 50,
      topK: 3,
      mnemicFlagsSnapshot: {
        schema_version: 1,
        revision: index,
        flags: { ...DEFAULT_FEATURE_FLAGS },
      },
      modelCallBudget: { limit: 2000 + index, used: 1100 + index },
      rows,
    },
    grades: questions.flatMap(({ id, checkpoint }) => [
      {
        questionId: id,
        method: "mnemic",
        outcome: index < (checkpoint === 50 ? 16 : 14) ? "correct" : "incorrect",
      },
      { questionId: id, method: "vector-memory", outcome: index < 13 ? "correct" : "abstain" },
    ]),
  };
}

it("scores 20 independently reviewed projects exactly like one 180-probe run", () => {
  const parts = projects.map((_, i) => submission(i));
  const single = scoreSurvivalPair({
    pair: { ...parts[0]!.pair, rows: parts.flatMap(({ pair }) => pair.rows) },
    grades: parts.flatMap(({ grades }) => grades),
  });
  const result = scoreSurvivalBatch(parts);
  expect(result.status).toBe("pass");
  expect(result.checkpoints).toEqual(single.checkpoints);
  expect(result.questionReviews).toEqual(single.questionReviews);
  expect(result.checkpoints.map((item) => item.mnemic.outcomeCounts.correct)).toEqual([48, 42, 42]);
  expect(result).toMatchObject({
    datasetId,
    seed: 12,
    topK: 3,
    inputTokenBudget: 50,
    mnemicFlags: DEFAULT_FEATURE_FLAGS,
    totalModelCalls: "22190",
  });
  expect(result).not.toHaveProperty("modelCallBudget");
  expect(result).not.toHaveProperty("mnemicFlagsSnapshot");
  expect(result.batches).toHaveLength(20);
  expect(result.batches[1]).toEqual({
    projectIds: [projects[1]!.id],
    questionIds: projects[1]!.questions.map((q) => q.id),
    flagRevision: 1,
    modelCallBudget: { limit: 2001, used: 1101 },
  });
  expect(JSON.stringify(result)).not.toMatch(/private-answer|PostgreSQL|referenceAnswer/);
  for (const part of parts) {
    part.pair.rows.reverse();
    part.grades.reverse();
  }
  expect(scoreSurvivalBatch(parts.reverse())).toEqual(result);
});

it("allows multiple projects per batch, preserves one-sided overflow and leaves missing grades unknown", () => {
  const a = submission(0, 0, 1);
  const b = submission(1, 0, 1);
  const c = submission(2, 0, 1);
  Reflect.deleteProperty(b.pair, "modelCallBudget");
  a.pair.rows.unshift(...c.pair.rows);
  a.grades.push(...c.grades);
  Object.assign(a.grades[0]!, { outcome: null });
  const overflow = b.pair.rows[0]!.mnemic;
  Object.assign(overflow, { status: "context-overflow", inputTokens: 51 });
  Reflect.deleteProperty(overflow, "answer");
  b.grades.shift();
  const result = scoreSurvivalBatch([b, a]);
  expect(result.batches[0]!.projectIds).toEqual(["database", projects[2]!.id]);
  expect(result.batches[1]!.modelCallBudget).toBeNull();
  expect(result.totalModelCalls).toBeNull();
  expect(result.checkpoints[0]).toMatchObject({
    status: "insufficient-data",
    leadPercentagePoints: null,
    mnemic: { outcomeCounts: { correct: 1, missing: 58, "context-overflow": 1 } },
    diagnostics: { selectedQuestions: 3, jointlyGradedQuestions: 1, bothCorrect: 1 },
  });
  expect(result.questionReviews.map(({ mnemic }) => mnemic.outcome)).toEqual([
    "ungraded",
    "context-overflow",
  ]);
});

it("sums capped invocation counts without losing integer precision", () => {
  const a = submission(0);
  a.pair.modelCallBudget = { limit: Number.MAX_SAFE_INTEGER, used: Number.MAX_SAFE_INTEGER };
  expect(scoreSurvivalBatch([a, submission(2)]).totalModelCalls).toBe("9007199254742093");
});

it("requires one to twenty nonempty batches of distinct projects", () => {
  for (const invalid of [
    [],
    submission(0),
    Array(21).fill(submission(0)),
    [submission(0, 0, 0)],
    [submission(0), submission(0)],
    [submission(0, 0, 3), submission(0, 3, 9)],
  ])
    expect(() => scoreSurvivalBatch(invalid)).toThrow();
});

it.each([
  { generationModel: "other-chat" },
  { embeddingModel: "other-embed" },
  { extractionModel: "other-extract" },
  { inputTokenBudget: 51 },
  { topK: 4 },
  { seed: 13 },
  { datasetId: "other-dataset" },
  { mnemicFlagsSnapshot: undefined },
  {
    mnemicFlagsSnapshot: {
      schema_version: 1,
      revision: 0,
      flags: { ...DEFAULT_FEATURE_FLAGS, memory_gate: false },
    },
  },
])("does not silently use the first batch's settings for %j", (change) => {
  const b = submission(1);
  Object.assign(b.pair, change);
  expect(() => scoreSurvivalBatch([submission(0), b])).toThrow();
});

it("rejects a grade moved into the wrong batch even when the combined grades are valid", () => {
  const a = submission(0);
  const b = submission(1);
  b.grades.push(a.grades.pop()!);
  expect(() => scoreSurvivalBatch([a, b])).toThrow();
});

it.each([
  { projectId: undefined },
  { traceId: undefined },
  { projectId: uuid(0).toUpperCase() },
  { projectId: uuid(99) },
  { traceId: uuid(100).toUpperCase() },
  { traceId: uuid(111) },
  { untilSessionId: "package-manager-s51" },
  { sourceEvidenceIds: ["database-s7-message"], beliefVersionIds: [uuid(500)] },
  {
    sourceEvidenceIds: ["package-manager-s7-message"],
    beliefVersionIds: [uuid(500).toUpperCase()],
  },
])("rejects missing, reused or out-of-scope replay identity (%j)", (fields) => {
  const a = submission(0);
  const b = submission(1);
  Object.assign(a.pair.rows[0]!.mnemic, {
    sourceEvidenceIds: ["database-s7-message"],
    beliefVersionIds: [uuid(500)],
  });
  Object.assign(b.pair.rows[0]!.mnemic, fields);
  expect(() => scoreSurvivalBatch([a, b])).toThrow();
});

it("accepts repeated references to the same version inside one project", () => {
  const a = submission(0, 0, 2);
  for (const { mnemic } of a.pair.rows) {
    mnemic.beliefVersionIds = [uuid(500)];
    mnemic.sourceEvidenceIds = ["database-s7-message"];
  }
  a.pair.rows[0]!.mnemic.projectId = uuid(0).toUpperCase();
  expect(scoreSurvivalBatch([a]).checkpoints[0]!.diagnostics.bothCorrect).toBe(2);
});

it("fails the entire CLI submission without disclosing invalid input or earlier results", () => {
  const a = submission(0);
  const b = submission(1);
  b.pair.rows[0]!.mnemic.sourceEvidenceIds = ["private-evidence"];
  b.pair.rows[0]!.mnemic.beliefVersionIds = [uuid(500)];
  const valid = JSON.stringify([a]);
  const invalidUtf8 = Buffer.from(valid);
  invalidUtf8[invalidUtf8.indexOf("private-answer")] = 0xff;
  for (const input of [
    JSON.stringify([a, b]),
    "[private",
    invalidUtf8,
    valid.padEnd(8 * 1024 * 1024 + 1),
  ]) {
    const result = spawnSync(
      process.execPath,
      ["--import", "tsx", "scripts/evaluate-survival-batch.ts"],
      {
        cwd: fileURLToPath(new URL("..", import.meta.url)),
        encoding: "utf8",
        input,
        timeout: 10_000,
      },
    );
    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe("INVALID_MEMORY_SURVIVAL_BATCH\n");
  }
}, 30_000);
