import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { DEFAULT_FEATURE_FLAGS } from "@mnemic/shared/flags";
import { expect, it } from "vitest";
import { tokenCounter } from "./fixtures/budget-tokenizer.js";
import { datasetId, projects, submission, uuid } from "./fixtures/survival-submission.js";
import { compareSurvivalAblation } from "../scripts/survival-ablation.js";
import { compareSurvivalMatrix } from "../scripts/survival-matrix.js";
import { scoreSurvivalBatch } from "../scripts/survival-batch.js";
import { scoreSurvivalPair } from "../scripts/survival-pair-scoring.js";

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
  expect(result).not.toHaveProperty("usageTotals");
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

function ablationParts(count: number) {
  const control = projects.slice(0, count).map((_, i) => submission(i));
  const variant = structuredClone(control);
  for (const { pair } of variant) {
    pair.mnemicFlagsSnapshot.flags.memory_gate = false;
    pair.mnemicFlagsSnapshot.revision += 10;
    pair.modelCallBudget.used -= 10;
    for (const { mnemic } of pair.rows) {
      mnemic.projectId = mnemic.projectId.replace(/^0/, "1");
      mnemic.traceId = mnemic.traceId.replace(/^0/, "1");
    }
  }
  return { control, variant };
}

function runAblation(input: unknown) {
  return spawnSync(process.execPath, ["--import", "tsx", "scripts/compare-survival-ablation.ts"], {
    cwd: fileURLToPath(new URL("..", import.meta.url)),
    encoding: "utf8",
    input: JSON.stringify(input),
    timeout: 10_000,
  });
}

it("pairs questions across unequal grading coverage without averaging batch percentages", () => {
  const { control, variant } = ablationParts(2);
  const [first, second, third] = projects[0]!.questions.map((q) => q.id);
  const [gain, missing, overflow] = projects[1]!.questions.map((q) => q.id);
  for (const grade of variant[0]!.grades) {
    if (grade.method === "mnemic") grade.outcome = "abstain";
  }
  control[1]!.grades[0]!.outcome = "incorrect";
  Object.assign(control[1]!.grades[2]!, { outcome: null });
  const skipped = variant[1]!.pair.rows[2]!.mnemic;
  Object.assign(skipped, { status: "context-overflow", inputTokens: 51 });
  Reflect.deleteProperty(skipped, "answer");
  variant[1]!.grades.splice(4, 1);
  variant[0]!.pair.rows.reverse();
  const result = runAblation({ control, variant: variant.reverse() });
  expect(result.status, result.stderr).toBe(0);
  expect(result.stderr).toBe("");
  expect(result.stdout).not.toMatch(/private-answer|01956fd4/);
  const report = JSON.parse(result.stdout);
  expect(report).toMatchObject({
    datasetId,
    flag: "memory_gate",
    seed: 12,
    inputTokenBudget: 50,
    topK: 3,
    control: { mnemicFlags: DEFAULT_FEATURE_FLAGS, totalModelCalls: "2201" },
    variant: { mnemicFlags: { memory_gate: false }, totalModelCalls: "2181" },
  });
  expect(report).not.toHaveProperty("modelCallLimit");
  expect(report).not.toHaveProperty("controlFlagsSnapshot");
  expect(report).not.toHaveProperty("variantFlagsSnapshot");
  expect(report.variant.batches).toEqual(scoreSurvivalBatch(variant).batches);
  expect(report.control.batches).toEqual(scoreSurvivalBatch(control).batches);
  expect(report.checkpoints[0]).toEqual({
    checkpoint: 50,
    selectedQuestions: 6,
    jointlyGradedQuestions: 4,
    controlCorrect: 3,
    variantCorrect: 1,
    controlAccuracyPercent: 75,
    variantAccuracyPercent: 25,
    deltaPercentagePoints: -50,
    gains: [gain],
    losses: [first, second, third],
    probeChanges: [
      ...[first, second, third].map((questionId) => ({
        questionId,
        control: { outcome: "correct", goldCoverage: "none" },
        variant: { outcome: "abstain", goldCoverage: "none" },
      })),
      {
        questionId: gain,
        control: { outcome: "incorrect", goldCoverage: "none" },
        variant: { outcome: "correct", goldCoverage: "none" },
      },
    ],
    excluded: [
      { questionId: missing, control: "ungraded", variant: "correct" },
      { questionId: overflow, control: "correct", variant: "context-overflow" },
    ],
  });
});

it("matches single-run checkpoint deltas for all 180 probes without inventing call counts", () => {
  const { control, variant } = ablationParts(20);
  variant[19]!.grades[16]!.outcome = "correct";
  for (const arm of [control, variant]) Reflect.deleteProperty(arm[0]!.pair, "modelCallBudget");
  function combined(arm: typeof control) {
    return {
      pair: { ...arm[0]!.pair, rows: arm.flatMap(({ pair }) => pair.rows) },
      grades: arm.flatMap(({ grades }) => grades),
    };
  }
  const single = compareSurvivalAblation({
    control: combined(control),
    variant: combined(variant),
  });
  const batch = compareSurvivalAblation({ control: control.reverse(), variant });
  expect(batch.checkpoints).toEqual(single.checkpoints);
  expect(batch.checkpoints[2]!.gains).toEqual([projects[19]!.questions[8]!.id]);
  expect(batch).toMatchObject({
    control: { totalModelCalls: null },
    variant: { totalModelCalls: null },
  });
});

type Arms = ReturnType<typeof ablationParts>;
it.each<[string, (arms: Arms) => void]>([
  [
    "regrouped projects",
    ({ variant }) => {
      const other = variant.pop()!;
      variant[0]!.pair.rows.push(...other.pair.rows);
      variant[0]!.grades.push(...other.grades);
    },
  ],
  ["a changed cap in the second batch", ({ variant }) => variant[1]!.pair.modelCallBudget.limit++],
  ["a missing cap", ({ variant }) => Reflect.deleteProperty(variant[0]!.pair, "modelCallBudget")],
  [
    "a shared replay project",
    ({ variant }) => {
      for (const { mnemic } of variant[1]!.pair.rows) mnemic.projectId = uuid(0).toUpperCase();
    },
  ],
  [
    "a shared trace",
    ({ variant }) => (variant[0]!.pair.rows[0]!.mnemic.traceId = uuid(118).toUpperCase()),
  ],
  [
    "a shared version",
    ({ control, variant }) => {
      for (const [i, arm] of [control, variant].entries()) {
        const row = arm[i]!.pair.rows[0]!.mnemic;
        row.beliefVersionIds = [i === 0 ? uuid(600) : uuid(600).toUpperCase()];
        Reflect.deleteProperty(row, "sourceEvidenceIds");
      }
    },
  ],
  [
    "a different extraction model",
    ({ variant }) => {
      for (const { pair } of variant) pair.extractionModel = "other";
    },
  ],
  [
    "the same effective flags",
    ({ variant }) => {
      for (const { pair } of variant) pair.mnemicFlagsSnapshot.flags.memory_gate = true;
    },
  ],
  [
    "multiple toggles",
    ({ variant }) => {
      for (const { pair } of variant) pair.mnemicFlagsSnapshot.flags.retrieval_keyword = false;
    },
  ],
  [
    "grades assigned to the wrong project",
    ({ control }) => control[0]!.grades.push(control[1]!.grades.pop()!),
  ],
  [
    "a different probe set",
    ({ variant }) => {
      variant[1]!.pair.rows.pop();
      variant[1]!.grades.splice(-2);
    },
  ],
])("rejects %s across ablation batches", (_label, mutate) => {
  const arms = ablationParts(2);
  mutate(arms);
  expect(() => compareSurvivalAblation(arms)).toThrow();
});

it("never mixes batched and single reviews, even for one project", () => {
  const { control, variant } = ablationParts(1);
  for (const invalid of [
    { control: control[0], variant },
    { control, variant: variant[0] },
  ]) {
    expect(() => compareSurvivalAblation(invalid)).toThrow();
  }
});

it("reports late batch mismatches through the CLI without leaking partial scores or answers", () => {
  const arms = ablationParts(2);
  arms.variant[1]!.pair.modelCallBudget.limit++;
  const result = runAblation(arms);
  expect(result.status).toBe(1);
  expect(result.stdout).toBe("");
  expect(result.stderr).toBe("INVALID_MEMORY_SURVIVAL_ABLATION\n");
});

function metering(tokens: string) {
  return {
    pricingRevision: "a".repeat(64),
    sdkCoverage: "complete",
    usage: {
      mnemic: { totalTokens: tokens, estimatedCost: { currency: "USD", amount: "0.000000000000" } },
      "vector-memory": { totalTokens: "0", estimatedCost: null },
    },
  };
}

function itemize(part: ReturnType<typeof submission>) {
  const priced = (calls: number, totalTokens: string, amount: string) => ({
    calls,
    totalTokens,
    estimatedCost: { currency: "USD", amount },
  });
  // One project, 500 cached session embeddings, nine vector queries and 18 answers.
  const receipt = {
    ...metering("101"),
    mnemicUsageBreakdown: {
      answers: priced(9, "1", "0.000000000001"),
      memory: priced(part.pair.modelCallBudget.used - 527, "100", "0.999999999999"),
    },
  };
  receipt.usage.mnemic.estimatedCost.amount = "1.000000000000";
  Object.assign(part.pair, { metering: receipt });
  return receipt;
}

it.each(["answers", "budget", "tokens", "cost", "coverage", "prices", "oversized", "extra field"])(
  "rejects inconsistent stage receipts before scoring a pair or merging its batch (%s)",
  (reason) => {
    const part = submission(0);
    const receipt = itemize(part);
    expect(scoreSurvivalPair(part).metering).toEqual(receipt);
    expect(scoreSurvivalBatch([part]).batches[0]?.metering).toEqual(receipt);
    const { answers, memory } = receipt.mnemicUsageBreakdown;
    if (reason === "answers") {
      answers.calls--;
      memory.calls++;
    }
    if (reason === "budget") memory.calls--;
    if (reason === "tokens") answers.totalTokens = "2";
    if (reason === "cost") memory.estimatedCost.amount = "1.000000000000";
    if (reason === "coverage") Object.assign(receipt.mnemicUsageBreakdown, { memory: null });
    if (reason === "prices") Object.assign(receipt, { pricingRevision: null });
    if (reason === "oversized") answers.totalTokens = "1".padStart(129, "0");
    if (reason === "extra field") Object.assign(answers, { text: "private-answer" });
    expect(() => scoreSurvivalPair(part)).toThrow();
    expect(() => scoreSurvivalBatch([part])).toThrow();
  },
);

it("counts each stage once despite missing grades and changes in batch order", () => {
  const { control, variant } = ablationParts(2);
  for (const arm of [...control, ...variant]) itemize(arm);
  variant[1]!.grades = [];
  const report = compareSurvivalAblation({ control, variant: variant.reverse() });
  expect(report).toMatchObject({
    control: {
      usageTotals: {
        mnemicUsageBreakdown: {
          answers: { calls: "18", totalTokens: "2", estimatedCost: { amount: "0.000000000002" } },
          memory: {
            calls: "1147",
            totalTokens: "200",
            estimatedCost: { amount: "1.999999999998" },
          },
        },
      },
    },
    usageDeltaByStage: {
      answers: { calls: "0", totalTokens: "0" },
      memory: { calls: "-20", totalTokens: "0", estimatedCost: { amount: "0.000000000000" } },
    },
  });
});

it("keeps earlier answer costs and later memory work when a whole batch overflows", () => {
  const first = submission(0);
  const overflow = submission(1);
  itemize(first);
  const receipt = itemize(overflow);
  for (const { mnemic } of overflow.pair.rows) {
    Object.assign(mnemic, { status: "context-overflow", inputTokens: 51 });
    Reflect.deleteProperty(mnemic, "answer");
  }
  overflow.grades = [];
  overflow.pair.modelCallBudget.used -= 9;
  Object.assign(receipt.mnemicUsageBreakdown.answers, {
    calls: 0,
    totalTokens: null,
    estimatedCost: null,
  });
  receipt.usage.mnemic.totalTokens = "100";
  receipt.usage.mnemic.estimatedCost.amount = "0.999999999999";
  expect(scoreSurvivalBatch([overflow]).usageTotals?.mnemicUsageBreakdown?.answers).toEqual({
    calls: "0",
    totalTokens: null,
    estimatedCost: null,
  });
  expect(scoreSurvivalBatch([first, overflow]).usageTotals?.mnemicUsageBreakdown).toMatchObject({
    answers: { calls: "9", totalTokens: "1", estimatedCost: { amount: "0.000000000001" } },
    memory: { calls: "1147", totalTokens: "200" },
  });
});

it("preserves independent answer receipts when one batch has incomplete SDK coverage", () => {
  const { control, variant } = ablationParts(2);
  for (const arm of control) itemize(arm);
  itemize(variant[0]!);
  const incomplete = itemize(variant[1]!);
  incomplete.sdkCoverage = "incomplete";
  Object.assign(incomplete.usage.mnemic, { totalTokens: null, estimatedCost: null });
  Object.assign(incomplete.mnemicUsageBreakdown, { memory: null });
  const report = compareSurvivalAblation({ control, variant });
  expect(report).toMatchObject({
    variant: {
      usageTotals: {
        mnemicUsageBreakdown: {
          answers: { calls: "18", totalTokens: "2" },
          memory: null,
        },
      },
    },
    usageDelta: { totalTokens: null, estimatedCost: null },
    usageDeltaByStage: { answers: { calls: "0", totalTokens: "0" }, memory: null },
  });
});

it.each(["legacy", "unmeasured"])("omits partial stage sums when a batch is %s", (kind) => {
  const { control, variant } = ablationParts(2);
  for (const arm of control) itemize(arm);
  const only = itemize(variant[0]!);
  if (kind === "legacy") Object.assign(variant[1]!.pair, { metering: metering("10") });
  const score = scoreSurvivalBatch(variant);
  expect(score.batches[0]?.metering).toEqual(only);
  expect(score.usageTotals).not.toHaveProperty("mnemicUsageBreakdown");
  expect(compareSurvivalAblation({ control, variant })).not.toHaveProperty("usageDeltaByStage");
});

it("keeps exact stage differences across a carry and suppresses prices across revisions", () => {
  const { control, variant } = ablationParts(2);
  const digits = "9".repeat(128);
  const receipts = [...control, ...variant].map(itemize);
  for (const receipt of receipts) {
    receipt.mnemicUsageBreakdown.answers.totalTokens = digits;
    receipt.mnemicUsageBreakdown.memory.totalTokens = "0";
    receipt.usage.mnemic.totalTokens = digits;
  }
  const last = receipts.at(-1)!;
  last.pricingRevision = "b".repeat(64);
  last.mnemicUsageBreakdown.answers.totalTokens = "9".repeat(127) + "8";
  last.usage.mnemic.totalTokens = last.mnemicUsageBreakdown.answers.totalTokens;
  expect(compareSurvivalAblation({ control, variant })).toMatchObject({
    usageDeltaByStage: {
      answers: { totalTokens: "-1", estimatedCost: null },
      memory: { totalTokens: "0", estimatedCost: null },
    },
  });
});

it("sums each measured batch once regardless of projects, probes and grading coverage", () => {
  const a = submission(0);
  const b = submission(1, 0, 1);
  a.pair.rows.push(...submission(2).pair.rows);
  b.grades = [];
  const first = metering("9007199254740993");
  const second = metering("9");
  first.usage.mnemic.estimatedCost.amount = "1234567890123456789.999999999999";
  second.usage.mnemic.estimatedCost.amount = "0.000000000002";
  Object.assign(a.pair, { metering: first });
  Object.assign(b.pair, { metering: second });
  const result = scoreSurvivalBatch([b, a]);
  expect(result).toMatchObject({
    usageTotals: {
      measuredBatches: 2,
      sdkCompleteBatches: 2,
      mnemic: {
        totalTokens: "9007199254741002",
        estimatedCost: { currency: "USD", amount: "1234567890123456790.000000000001" },
      },
      "vector-memory": { totalTokens: "0", estimatedCost: null },
    },
  });
  expect(scoreSurvivalBatch([a, b])).toEqual(result);
});

it("bounds integer digits independently for offline sums without rewriting receipts", () => {
  const draft = submission(0);
  const digits = "9".repeat(128);
  const receipt = metering(digits);
  receipt.usage.mnemic.estimatedCost.amount = digits + "9.000000000000";
  const price = { currency: "EUR", amount: digits + ".000000000001" };
  Object.assign(receipt.usage["vector-memory"], {
    totalTokens: digits + "9",
    estimatedCost: price,
  });
  Object.assign(draft.pair, { metering: receipt });
  expect(scoreSurvivalBatch([draft])).toMatchObject({
    batches: [{ metering: receipt }],
    usageTotals: {
      mnemic: { totalTokens: digits, estimatedCost: null },
      "vector-memory": { totalTokens: null, estimatedCost: price },
    },
  });
});

it("isolates incomplete SDK coverage from vector receipts and preserves zero prices", () => {
  const parts = [submission(0), submission(1)];
  for (const [i, part] of parts.entries()) {
    const receipt = metering("99");
    Object.assign(receipt.usage["vector-memory"], {
      totalTokens: "12",
      estimatedCost: { currency: "EUR", amount: "0.000000000000" },
    });
    if (i === 0) {
      receipt.sdkCoverage = "incomplete";
      Object.assign(receipt.usage.mnemic, { totalTokens: null, estimatedCost: null });
    }
    Object.assign(part.pair, { metering: receipt });
  }
  expect(scoreSurvivalBatch(parts)).toMatchObject({
    usageTotals: {
      measuredBatches: 2,
      sdkCompleteBatches: 1,
      mnemic: { totalTokens: null, estimatedCost: null },
      "vector-memory": {
        totalTokens: "24",
        estimatedCost: { currency: "EUR", amount: "0.000000000000" },
      },
    },
  });
});

it.each(["currency", "missing price", "revision", "unpriced SDK"])(
  "withholds only the affected cost for %s",
  (reason) => {
    const parts = [submission(0), submission(1)];
    for (const [i, part] of parts.entries()) {
      const receipt = metering("11");
      Object.assign(receipt.usage["vector-memory"], {
        estimatedCost: { currency: "USD", amount: "1.000000000000" },
      });
      if (reason === "unpriced SDK") Object.assign(receipt, { pricingRevision: null });
      if (i === 1) {
        if (reason === "currency") receipt.usage.mnemic.estimatedCost.currency = "EUR";
        if (reason === "missing price")
          Object.assign(receipt.usage.mnemic, { estimatedCost: null });
        if (reason === "revision") receipt.pricingRevision = "b".repeat(64);
      }
      Object.assign(part.pair, { metering: receipt });
    }
    expect(scoreSurvivalBatch(parts)).toMatchObject({
      usageTotals: {
        mnemic: { totalTokens: "22", estimatedCost: null },
        "vector-memory": {
          totalTokens: "0",
          estimatedCost: { currency: "USD", amount: "2.000000000000" },
        },
      },
    });
  },
);

it("subtracts complete Mnemic totals once across reordered batches, including carries", () => {
  const { control, variant } = ablationParts(2);
  for (const row of [...control, ...variant]) {
    const receipt = metering("9".repeat(128));
    receipt.usage.mnemic.estimatedCost.amount = "9".repeat(128) + ".999999999999";
    Object.assign(row.pair, { metering: receipt });
  }
  const cheaper = metering("9".repeat(127) + "8");
  cheaper.usage.mnemic.estimatedCost.amount = "9".repeat(128) + ".999999999998";
  cheaper.usage["vector-memory"].totalTokens = "1000";
  Object.assign(variant[1]!.pair, { metering: cheaper });
  const result = runAblation({ control, variant: variant.reverse() });
  expect(result.status, result.stderr).toBe(0);
  expect(JSON.parse(result.stdout).usageDelta).toEqual({
    totalTokens: "-1",
    estimatedCost: { currency: "USD", amount: "-0.000000000001" },
  });
  expect(result.stdout.match(/"usageDelta"/g)).toHaveLength(1);
});

it.each(["revision", "unpriced", "currency", "oversized cost"] as const)(
  "keeps token changes independent of incompatible prices (%s)",
  (reason) => {
    const { control, variant } = ablationParts(1);
    const before = metering("9007199254740992");
    const after = metering("9007199254740993");
    if (reason === "revision") after.pricingRevision = "b".repeat(64);
    if (reason === "unpriced") {
      for (const receipt of [before, after]) Object.assign(receipt, { pricingRevision: null });
    }
    if (reason === "currency") after.usage.mnemic.estimatedCost.currency = "EUR";
    if (reason === "oversized cost")
      after.usage.mnemic.estimatedCost.amount = "1".repeat(129) + ".000000000000";
    Object.assign(control[0]!.pair, { metering: before });
    Object.assign(variant[0]!.pair, { metering: after });
    for (const input of [
      { control, variant },
      { control: control[0], variant: variant[0] },
    ]) {
      expect(compareSurvivalAblation(input)).toMatchObject({
        usageDelta: { totalTokens: "1", estimatedCost: null },
      });
    }
  },
);

it("keeps ablation totals separate and preserves prices when tokens are unknown", () => {
  const { control, variant } = ablationParts(2);
  for (const row of control) Object.assign(row.pair, { metering: metering("41") });
  for (const row of variant) {
    const receipt = metering("15");
    Object.assign(receipt.usage.mnemic, { totalTokens: null });
    Object.assign(row.pair, { metering: receipt });
  }
  expect(compareSurvivalAblation({ control, variant })).toMatchObject({
    control: { usageTotals: { mnemic: { totalTokens: "82" } } },
    usageDelta: { totalTokens: null, estimatedCost: { currency: "USD", amount: "0.000000000000" } },
    variant: {
      usageTotals: {
        mnemic: {
          totalTokens: null,
          estimatedCost: { currency: "USD", amount: "0.000000000000" },
        },
      },
    },
  });
});

it("keeps measured and legacy runs separate when sorting and comparing Survival batches", () => {
  const { control, variant } = ablationParts(2);
  const before = metering("9007199254740993");
  const after = metering("77");
  Object.assign(control[0]!.pair, { metering: before });
  Object.assign(variant[0]!.pair, { metering: after });
  const batch = scoreSurvivalBatch([...control].reverse());
  expect(batch).not.toHaveProperty("metering");
  expect(batch).toMatchObject({
    usageTotals: {
      measuredBatches: 1,
      sdkCompleteBatches: 1,
      mnemic: { totalTokens: null, estimatedCost: null },
      "vector-memory": { totalTokens: null, estimatedCost: null },
    },
  });
  expect(batch.batches[0]).toMatchObject({ metering: before });
  expect(batch.batches[1]).not.toHaveProperty("metering");
  const diff = compareSurvivalAblation({ control, variant });
  expect(diff).toMatchObject({
    control: { batches: [{ metering: before }, { flagRevision: 1 }] },
    variant: { batches: [{ metering: after }, { flagRevision: 11 }] },
    usageDelta: { totalTokens: null, estimatedCost: null },
  });
  expect(diff.checkpoints[0]?.deltaPercentagePoints).toBe(0);
});

it("preserves per-side metering in single-run ablations without inventing legacy costs", () => {
  const { control, variant } = ablationParts(1);
  const compare = () => compareSurvivalAblation({ control: control[0], variant: variant[0] });
  expect(compare()).not.toHaveProperty("controlMetering");
  expect(compare()).not.toHaveProperty("usageDelta");
  Object.assign(control[0]!.pair, { metering: metering("123") });
  expect(compare()).toMatchObject({ controlMetering: metering("123") });
  expect(compare()).not.toHaveProperty("variantMetering");
  expect(compare()).not.toHaveProperty("usageDelta");
  Object.assign(variant[0]!.pair, { metering: metering("456") });
  expect(compare()).toMatchObject({
    controlMetering: metering("123"),
    variantMetering: metering("456"),
    usageDelta: {
      totalTokens: "333",
      estimatedCost: { currency: "USD", amount: "0.000000000000" },
    },
  });
});

it("keeps incomplete SDK coverage explicit on the paired score and leaves old artifacts alone", () => {
  const data = submission(0);
  expect(scoreSurvivalPair(data)).not.toHaveProperty("metering");
  const partial = {
    pricingRevision: null,
    sdkCoverage: "incomplete",
    usage: {
      mnemic: { totalTokens: null, estimatedCost: null },
      "vector-memory": { totalTokens: "123", estimatedCost: null },
    },
  };
  Object.assign(data.pair, { metering: partial });
  expect(scoreSurvivalPair(data)).toMatchObject({ metering: partial });
});

it.each([
  { pricingRevision: "unknown" },
  { sdkCoverage: "incomplete" },
  { sdkCoverage: "ok" },
  { usage: { mnemic: metering("12").usage.mnemic } },
  { usage: { ...metering("12").usage, extra: "private" } },
  { usage: metering("-1").usage },
  { usage: { ...metering("12").usage, "vector-memory": { totalTokens: 3, estimatedCost: null } } },
  {
    usage: {
      ...metering("12").usage,
      mnemic: { totalTokens: null, estimatedCost: { currency: "USD", amount: "1.2" } },
    },
  },
  { extra: "private" },
])("rejects invalid metering on single and batch inputs (%j)", (fields) => {
  const data = submission(0);
  Object.assign(data.pair, { metering: { ...metering("12"), ...fields } });
  expect(() => scoreSurvivalPair(data)).toThrow();
  expect(() => scoreSurvivalBatch([data])).toThrow();
});

it("requires the invocation counter on every measured submission", () => {
  const data = submission(0);
  Object.assign(data.pair, { metering: metering("12") });
  Reflect.deleteProperty(data.pair, "modelCallBudget");
  expect(() => scoreSurvivalBatch([data])).toThrow();
  expect(() => scoreSurvivalPair(data)).toThrow();
});

it("keeps the token counter through both Survival ablation layouts and the matrix", async () => {
  const { control, variant } = ablationParts(2);
  for (const { pair } of [...control, ...variant]) Object.assign(pair, { tokenCounter });
  expect(scoreSurvivalBatch(control)).toHaveProperty("tokenCounter", tokenCounter);
  expect(compareSurvivalAblation({ control: control[0], variant: variant[0] })).toHaveProperty(
    "tokenCounter",
    tokenCounter,
  );
  expect(compareSurvivalAblation({ control, variant })).toHaveProperty(
    "tokenCounter",
    tokenCounter,
  );
  expect((await compareSurvivalMatrix([control, variant])).settings).toHaveProperty(
    "tokenCounter",
    tokenCounter,
  );
});

it.each([null, { replyTokens: 0 }, { tokenizerConfigSha256: "f".repeat(64) }])(
  "refuses to pool different or unrecorded Survival token counters %#",
  async (change) => {
    const { control, variant } = ablationParts(2);
    for (const { pair } of control) Object.assign(pair, { tokenCounter });
    if (change) {
      for (const { pair } of variant)
        Object.assign(pair, { tokenCounter: { ...tokenCounter, ...change } });
    }
    expect(() => compareSurvivalAblation({ control: control[0], variant: variant[0] })).toThrow(
      "MISMATCHED_SURVIVAL_ABLATION_RUNS",
    );
    expect(() => compareSurvivalAblation({ control, variant })).toThrow(
      "MISMATCHED_SURVIVAL_ABLATION_RUNS",
    );
    await expect(compareSurvivalMatrix([control, variant])).rejects.toThrow(
      "MISMATCHED_SURVIVAL_ABLATION_RUNS",
    );
    Object.assign(variant[1]!.pair, { tokenCounter });
    expect(() => scoreSurvivalBatch(variant)).toThrow("MISMATCHED_SURVIVAL_BATCH_SETTINGS");
  },
);
