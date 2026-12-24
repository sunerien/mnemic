import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import type { FeatureFlags } from "@mnemic/shared/flags";
import { compareSurvivalAblation } from "../scripts/survival-ablation.js";
import { compareSurvivalMatrix } from "../scripts/survival-matrix.js";
import { datasetId, projects, submission, uuid } from "./fixtures/survival-submission.js";

function arm(n: number, flag?: keyof FeatureFlags, size = 2) {
  return projects.slice(0, size).map((_, i) => {
    const draft = submission(i);
    const { flags } = draft.pair.mnemicFlagsSnapshot;
    if (flag) flags[flag] = !flags[flag];
    draft.pair.mnemicFlagsSnapshot.revision += n;
    for (const row of draft.pair.rows) {
      row.mnemic.projectId = row.mnemic.projectId.replace(/^0/, String(n));
      row.mnemic.traceId = row.mnemic.traceId.replace(/^0/, String(n));
    }
    return draft;
  });
}

it("measures enabled minus disabled on the same questions for every switch", async () => {
  const control = arm(0);
  const gate = arm(1, "memory_gate");
  const entity = arm(2, "retrieval_entity");
  const [a, b, c, d, e, f] = projects
    .slice(0, 2)
    .flatMap((p) => p.questions.slice(0, 3).map((q) => q.id));
  // Control misses A. Gate-off loses B. Entity-on gains A.
  for (const batch of [control, gate]) batch[0]!.grades[0]!.outcome = "incorrect";
  gate[0]!.grades[2]!.outcome = "abstain";
  // C is unavailable in the control. D and E are missing in different variants.
  Object.assign(control[0]!.grades[4]!, { outcome: null });
  entity[1]!.grades.shift();
  const overflow = gate[1]!.pair.rows[1]!.mnemic;
  Object.assign(overflow, { status: "context-overflow", inputTokens: 51 });
  Reflect.deleteProperty(overflow, "answer");
  gate[1]!.grades.splice(2, 1);
  // A missing vector grade must not remove F from the Mnemic comparison.
  control[1]!.grades.splice(5, 1);
  // Gate has a coverage change on D, but entity has no grade for D.
  gate[1]!.pair.rows[0]!.mnemic.beliefVersionIds = [uuid(900)];
  gate[1]!.pair.rows[0]!.mnemic.sourceEvidenceIds = ["package-manager-s7-message"];
  const report = await compareSurvivalMatrix([control, gate, entity]);
  expect(report.settings).toMatchObject({ datasetId, seed: 12, topK: 3, inputTokenBudget: 50 });
  expect(report.control.totalModelCalls).toBe("2201");
  expect(report.variants.map((v) => v.flag)).toEqual(["retrieval_entity", "memory_gate"]);
  expect(report.missingFlags).toEqual([
    "retrieval_vector",
    "retrieval_keyword",
    "retrieval_time",
    "authority_resolution",
    "read_time_reinforcement",
  ]);
  expect(report.unsupportedFlags).toEqual(["decay", "reranker", "read_time_resolution"]);
  const early = report.checkpoints[0]!;
  expect(early).toMatchObject({
    checkpoint: 50,
    selectedQuestions: 6,
    jointlyGradedQuestions: 3,
    controlCorrect: 2,
    includedIds: [a, b, f],
    excluded: [
      { questionId: c, ungraded: ["control"], contextOverflow: [] },
      { questionId: d, ungraded: ["retrieval_entity"], contextOverflow: [] },
      { questionId: e, ungraded: [], contextOverflow: ["memory_gate"] },
    ],
    variants: [
      {
        flag: "retrieval_entity",
        variantCorrect: 3,
        gains: [a],
        losses: [],
        probeChanges: [
          {
            questionId: a,
            control: { outcome: "incorrect", goldCoverage: "none" },
            variant: { outcome: "correct", goldCoverage: "none" },
          },
        ],
        deltaPercentagePoints: 100 / 3,
        contributionPercentagePoints: 100 / 3,
      },
      {
        flag: "memory_gate",
        variantCorrect: 1,
        gains: [],
        losses: [b],
        probeChanges: [
          {
            questionId: b,
            control: { outcome: "correct", goldCoverage: "none" },
            variant: { outcome: "abstain", goldCoverage: "none" },
          },
        ],
        deltaPercentagePoints: -100 / 3,
        contributionPercentagePoints: 100 / 3,
      },
    ],
  });
  expect(early.controlAccuracyPercent).toBeCloseTo(200 / 3);
  expect(JSON.stringify(report)).not.toMatch(/private-answer|01956fd4|traceId|referenceAnswer/);
  control[0]!.pair.rows.reverse();
  expect(await compareSurvivalMatrix([control.reverse(), entity.reverse(), gate])).toEqual(report);
});

it("returns null without common grades and keeps negative and zero effects distinct", async () => {
  const [control] = arm(0);
  const [variant] = arm(1, "retrieval_keyword");
  variant!.grades = variant!.grades.slice(6);
  control!.grades[6]!.outcome = "incorrect";
  const report = await compareSurvivalMatrix([control, variant]);
  expect(report.checkpoints[0]).toMatchObject({
    jointlyGradedQuestions: 0,
    controlAccuracyPercent: null,
    variants: [
      {
        variantAccuracyPercent: null,
        deltaPercentagePoints: null,
        contributionPercentagePoints: null,
        probeChanges: [],
      },
    ],
  });
  expect(report.checkpoints[1]!.variants[0]!.contributionPercentagePoints).toBeCloseTo(-100 / 3);
  expect(report.checkpoints[2]!.variants[0]!.contributionPercentagePoints).toBe(0);
});

it("reports all seven supported switches for 180 probes with one shared control", async () => {
  const flags = [
    "retrieval_vector",
    "retrieval_keyword",
    "retrieval_entity",
    "retrieval_time",
    "memory_gate",
    "authority_resolution",
    "read_time_reinforcement",
  ] as const;
  const control = arm(0, undefined, 20);
  const metering = {
    pricingRevision: null,
    sdkCoverage: "complete",
    usage: {
      mnemic: { totalTokens: "9007199254740993", estimatedCost: null },
      "vector-memory": { totalTokens: "250", estimatedCost: null },
    },
  };
  Object.assign(control[0]!.pair, { metering });
  const result = await compareSurvivalMatrix([
    control,
    ...flags.map((flag, i) => arm(i + 1, flag, 20)),
  ]);
  expect(result.control.batches[0]).toMatchObject({ metering });
  expect(result.control.totalModelCalls).toBe("22190");
  expect(JSON.stringify(result).split("9007199254740993")).toHaveLength(2);
  expect(result.missingFlags).toEqual([]);
  expect(result.variants.map((v) => v.flag)).toEqual(flags);
  expect(
    result.checkpoints.map((c) => [c.checkpoint, c.jointlyGradedQuestions, c.controlCorrect]),
  ).toEqual([
    [50, 60, 48],
    [100, 60, 42],
    [500, 60, 42],
  ]);
});

it("requires independent traces for a time comparison even with one draft per arm", () => {
  const control = arm(0)[0]!;
  const variant = arm(1, "retrieval_time")[0]!;
  expect(compareSurvivalAblation({ control, variant }).flag).toBe("retrieval_time");
  variant.pair.rows[0]!.mnemic.traceId = control.pair.rows[0]!.mnemic.traceId;
  expect(() => compareSurvivalAblation({ control, variant })).toThrow(
    "INVALID_SURVIVAL_BATCH_REPLAY",
  );
});

it("rejects a repeated comparison even with fresh projects and traces", async () => {
  await expect(
    compareSurvivalMatrix([arm(0), arm(1, "memory_gate"), arm(2, "memory_gate")]),
  ).rejects.toThrow("DUPLICATE_SURVIVAL_FLAG");
});

function reinforcementPair() {
  const control = arm(0, undefined, 1)[0]!;
  const variant = arm(1, "read_time_reinforcement", 1)[0]!;
  const selected = "abcdef12-265a-76f0-9afa-000000000123";
  function select(draft: typeof control, index: number, id: string) {
    const row = draft.pair.rows[index]!.mnemic;
    row.beliefVersionIds = [id];
    row.sourceEvidenceIds = ["database-s7-message"];
  }
  select(control, 0, uuid(500));
  select(variant, 0, selected);
  select(variant, 3, selected.toUpperCase());
  select(variant, 6, uuid(501));
  variant.grades = [];
  return { control, variant };
}

it("counts repeated versions across checkpoints even when ungraded, without reporting IDs", async () => {
  const { control, variant } = reinforcementPair();
  const selectionExposure = {
    control: { questionsWithSelections: 1, versionSelections: 1, repeatVersionSelections: 0 },
    variant: { questionsWithSelections: 3, versionSelections: 3, repeatVersionSelections: 1 },
  };
  const pair = compareSurvivalAblation({ control, variant });
  const batch = compareSurvivalAblation({ control: [control], variant: [variant] });
  const matrix = await compareSurvivalMatrix([control, variant, arm(2, "memory_gate", 1)]);
  const comparison = { flag: "read_time_reinforcement", selectionExposure };
  expect(pair).toMatchObject(comparison);
  expect(batch).toMatchObject(comparison);
  expect(matrix.variants[1]).toMatchObject(comparison);
  expect(matrix.variants[0]).not.toHaveProperty("selectionExposure");
  expect(matrix.checkpoints.every((c) => c.jointlyGradedQuestions === 0)).toBe(true);
  expect(JSON.stringify([pair, batch, matrix])).not.toMatch(
    /abcdef12|private-answer|database-s7-message/i,
  );
  expect(compareSurvivalAblation({ control: variant, variant: control })).toMatchObject({
    selectionExposure: { control: selectionExposure.variant, variant: selectionExposure.control },
  });
});

it.each([
  "missing versions",
  "missing sources",
  "changed source",
  "abstained",
  "shared project",
  "shared version",
  "shared trace",
])(
  "rejects unreliable reinforcement exposure in single and matrix comparisons (%s)",
  async (reason) => {
    const { control, variant } = reinforcementPair();
    const before = control.pair.rows[0]!.mnemic;
    const after = variant.pair.rows[0]!.mnemic;
    if (reason === "missing versions") {
      Reflect.deleteProperty(before, "beliefVersionIds");
      Reflect.deleteProperty(before, "sourceEvidenceIds");
    }
    if (reason === "missing sources") Reflect.deleteProperty(after, "sourceEvidenceIds");
    if (reason === "changed source") after.sourceEvidenceIds = ["database-s20-message"];
    if (reason === "abstained") Object.assign(after, { retrievalAbstained: true });
    if (reason === "shared project")
      for (const row of variant.pair.rows) row.mnemic.projectId = before.projectId;
    if (reason === "shared version") before.beliefVersionIds = after.beliefVersionIds;
    if (reason === "shared trace") after.traceId = before.traceId;
    const error = reason.startsWith("shared")
      ? /INVALID_SURVIVAL_BATCH_/
      : /INVALID_SURVIVAL_EXPOSURE/;
    expect(() => compareSurvivalAblation({ control, variant })).toThrow(error);
    await expect(compareSurvivalMatrix([control, variant])).rejects.toThrow(error);
  },
);

it("rejects reinforcement results that also claim read-time resolution", async () => {
  const { control, variant } = reinforcementPair();
  for (const draft of [control, variant])
    draft.pair.mnemicFlagsSnapshot.flags.read_time_resolution = true;
  expect(() => compareSurvivalAblation({ control, variant })).toThrow(
    "INVALID_SURVIVAL_ABLATION_FLAG",
  );
  await expect(compareSurvivalMatrix([control, variant])).rejects.toThrow(
    "INVALID_SURVIVAL_ABLATION_FLAG",
  );
});

it("attaches costs once per matrix arm even when all its questions are excluded", async () => {
  const control = arm(0);
  const variant = arm(1, "retrieval_keyword");
  for (const batch of [...control, ...variant]) {
    batch.grades = [];
    const count = batch.pair.mnemicFlagsSnapshot.flags.retrieval_keyword ? "10" : "25";
    Object.assign(batch.pair, {
      metering: {
        pricingRevision: "b".repeat(64),
        sdkCoverage: "complete",
        usage: {
          mnemic: {
            totalTokens: count,
            estimatedCost: { currency: "USD", amount: count + ".000000000000" },
          },
          "vector-memory": { totalTokens: "2", estimatedCost: null },
        },
      },
    });
  }
  const result = await compareSurvivalMatrix([control, variant, arm(2, "memory_gate")]);
  expect(result.control).toMatchObject({ usageTotals: { mnemic: { totalTokens: "20" } } });
  expect(result.variants[0]).toMatchObject({
    flag: "retrieval_keyword",
    usageDelta: {
      totalTokens: "30",
      estimatedCost: { currency: "USD", amount: "30.000000000000" },
    },
    usageTotals: {
      mnemic: { totalTokens: "50", estimatedCost: { currency: "USD", amount: "50.000000000000" } },
      "vector-memory": { totalTokens: "4" },
    },
  });
  expect(result.variants[1]).not.toHaveProperty("usageTotals");
  expect(result.variants[1]).not.toHaveProperty("usageDelta");
  expect(JSON.stringify(result).match(/"usageDelta"/g)).toHaveLength(1);
  expect(result.checkpoints.every((c) => c.jointlyGradedQuestions === 0)).toBe(true);
  expect(JSON.stringify(result).match(/"usageTotals"/g)).toHaveLength(2);
});

it("compares every measured variant with the control using its own pricing and coverage", async () => {
  function measured(n: number, flag?: keyof FeatureFlags) {
    const draft = arm(n, flag, 1)[0]!;
    const complete = n !== 3;
    Object.assign(draft.pair, {
      metering: {
        pricingRevision: (n === 1 ? "b" : "a").repeat(64),
        sdkCoverage: complete ? "complete" : "incomplete",
        usage: {
          mnemic: {
            totalTokens: complete ? String(10 - n) : null,
            estimatedCost: complete ? { currency: "USD", amount: n + ".000000000000" } : null,
          },
          "vector-memory": { totalTokens: "0", estimatedCost: null },
        },
      },
    });
    return draft;
  }
  const report = await compareSurvivalMatrix([
    measured(0),
    measured(3, "retrieval_keyword"),
    measured(1, "memory_gate"),
    measured(2, "retrieval_entity"),
  ]);
  expect(report.variants).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        flag: "memory_gate",
        usageDelta: { totalTokens: "-1", estimatedCost: null },
      }),
      expect.objectContaining({
        flag: "retrieval_entity",
        usageDelta: {
          totalTokens: "-2",
          estimatedCost: { currency: "USD", amount: "2.000000000000" },
        },
      }),
      expect.objectContaining({
        flag: "retrieval_keyword",
        usageDelta: { totalTokens: null, estimatedCost: null },
      }),
    ]),
  );
});

it("requires a control and at least one variant", async () => {
  for (const records of [[], [arm(0)]])
    await expect(compareSurvivalMatrix(records)).rejects.toThrow("INCOMPLETE_SURVIVAL_MATRIX");
});

it.each<[string, (last: ReturnType<typeof arm>) => void, string]>([
  [
    "two changes",
    (rows) => {
      for (const { pair } of rows) pair.mnemicFlagsSnapshot.flags.retrieval_vector = false;
    },
    "INVALID_SURVIVAL_ABLATION_FLAG",
  ],
  [
    "no changes",
    (rows) => {
      for (const { pair } of rows) pair.mnemicFlagsSnapshot.flags.retrieval_entity = false;
    },
    "INVALID_SURVIVAL_ABLATION_FLAG",
  ],
  [
    "different seeds",
    (rows) => {
      for (const { pair } of rows) pair.seed++;
    },
    "MISMATCHED_SURVIVAL_ABLATION_RUNS",
  ],
  ["missing projects", (rows) => rows.pop(), "MISMATCHED_SURVIVAL_ABLATION_BATCHES"],
  [
    "different per-project limits",
    (rows) => rows[1]!.pair.modelCallBudget.limit++,
    "MISMATCHED_SURVIVAL_ABLATION_BATCHES",
  ],
  [
    "a project reused between variants",
    (rows) => {
      const reused = arm(1)[0]!.pair.rows[0]!.mnemic.projectId.toUpperCase();
      for (const { mnemic } of rows[1]!.pair.rows) mnemic.projectId = reused;
    },
    "INVALID_SURVIVAL_BATCH_PROJECT",
  ],
  [
    "a trace reused between variants",
    (rows) =>
      (rows[1]!.pair.rows[0]!.mnemic.traceId =
        arm(1)[0]!.pair.rows[0]!.mnemic.traceId.toUpperCase()),
    "INVALID_SURVIVAL_BATCH_REPLAY",
  ],
  [
    "misplaced grades",
    (rows) => rows[1]!.grades.push(rows[0]!.grades.pop()!),
    "MISPLACED_SURVIVAL_BATCH_GRADE",
  ],
  [
    "a duplicate vector grade",
    (rows) => rows[0]!.grades.push(rows[0]!.grades[1]!),
    "INVALID_SURVIVAL_GRADE",
  ],
])("rejects %s in a later arm", async (_name, mutate, error) => {
  const last = arm(2, "retrieval_entity");
  mutate(last);
  await expect(compareSurvivalMatrix([arm(0), arm(1, "memory_gate"), last])).rejects.toThrow(error);
});

it("rejects unsupported toggles and shared belief versions across two variants", async () => {
  await expect(compareSurvivalMatrix([arm(0), arm(1, "decay")])).rejects.toThrow(
    "INVALID_SURVIVAL_ABLATION_FLAG",
  );
  const gate = arm(1, "memory_gate");
  const entity = arm(2, "retrieval_entity");
  for (const batch of [gate, entity]) {
    const row = batch[0]!.pair.rows[0]!.mnemic;
    row.beliefVersionIds = [uuid(501)];
    row.sourceEvidenceIds = ["database-s7-message"];
  }
  await expect(compareSurvivalMatrix([arm(0), gate, entity])).rejects.toThrow(
    "INVALID_SURVIVAL_BATCH_VERSION",
  );
});

function cli(input: string | Buffer, args: string[] = []) {
  return spawnSync(
    process.execPath,
    ["--import", "tsx", "scripts/compare-survival-matrix.ts", ...args],
    {
      cwd: fileURLToPath(new URL("..", import.meta.url)),
      env: { DATABASE_URL: "unusable" },
      encoding: "utf8",
      timeout: 10000,
      input,
    },
  );
}

it("accepts bounded JSONL without a final newline and emits only a complete report", async () => {
  const records = [arm(0)[0], arm(1, "memory_gate")[0]];
  const [first, second] = records.map((r) => JSON.stringify(r));
  const valid = first!.padEnd(8 * 1024 * 1024) + "\n" + second;
  const result = cli(valid);
  expect(result.status, result.stderr).toBe(0);
  expect(result.stderr).toBe("");
  expect(result.stdout).toBe(JSON.stringify(await compareSurvivalMatrix(records)) + "\n");
  const over = cli(" " + valid);
  expect(over.status).toBe(1);
  expect(over.stdout).toBe("");
  expect(over.stderr).toBe("INVALID_MEMORY_SURVIVAL_MATRIX\n");
});

it("fails closed on an invalid last record, malformed UTF-8, blank line or extra argument", () => {
  const valid = [arm(0), arm(1, "memory_gate")].map((r) => JSON.stringify(r)).join("\n") + "\n";
  const malformed = Buffer.from(JSON.stringify(arm(2, "retrieval_entity")));
  malformed[malformed.indexOf("private-answer")] = 0xff;
  for (const result of [
    cli(valid + "private-data"),
    cli(valid + "\n"),
    cli(Buffer.concat([Buffer.from(valid), malformed])),
    cli(valid, ["private-argument"]),
    cli(valid + JSON.stringify(arm(2, "memory_gate"))),
  ]) {
    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe("INVALID_MEMORY_SURVIVAL_MATRIX\n");
  }
});
