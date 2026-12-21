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

function withOverflow(...ids: string[]) {
  const data = input();
  const fullContext = data.runs.find(({ method }) => method === "full-context")!;
  fullContext.annotations.questions = fullContext.annotations.questions.filter(
    ({ id }) => !ids.includes(id),
  );
  return { ...data, fullContextOverflowQuestionIds: ids };
}

describe("full-context overflow comparison", () => {
  it("scores fitting and overflowing questions on separate matched populations", () => {
    const data = withOverflow(correction.id);
    const mem0 = data.runs.find(({ method }) => method === "mem0-style")!;
    mem0.annotations.questions.find(({ id }) => id === correction.id)!.observed = "incorrect";
    const report = compareMemoryRuns(data);

    expect(report.questionIds).toEqual([historical.id, deleted.id]);
    expect(report.rows.map(({ method }) => method)).toEqual(methods);
    expect(report.rows[0]).toMatchObject({
      totalTokens: "9007199254740993",
      estimatedCost: { currency: "USD", amount: "0.010000000001" },
      metrics: { writePrecision: { numerator: 1, denominator: 1, value: 1 } },
    });
    for (const row of report.rows) {
      expect(row.metrics.conflictResolutionAccuracy).toEqual({
        numerator: 0,
        denominator: 0,
        value: null,
      });
      expect(row.metrics.abstentionAccuracy.denominator).toBe(2);
    }

    const overflow = report.fullContextOverflow!;
    expect(overflow.questionIds).toEqual([correction.id]);
    expect(overflow.rows.map(({ method }) => method)).toEqual(
      methods.filter((method) => method !== "full-context"),
    );
    expect(overflow.rows.find(({ method }) => method === "mem0-style")).toEqual({
      method: "mem0-style",
      metrics: {
        conflictResolutionAccuracy: { numerator: 0, denominator: 1, value: 0 },
        temporalAccuracy: { numerator: 0, denominator: 0, value: null },
        staleRecallRate: { numerator: 1, denominator: 1, value: 1 },
        abstentionAccuracy: { numerator: 1, denominator: 1, value: 1 },
      },
    });
  });

  it("retains the eligible methods when no full-context questions fit", () => {
    const report = compareMemoryRuns(withOverflow(deleted.id, historical.id, correction.id));
    expect(report.questionIds).toEqual([]);
    expect(report.rows.find(({ method }) => method === "full-context")?.metrics).toMatchObject({
      conflictResolutionAccuracy: { denominator: 0, value: null },
      abstentionAccuracy: { denominator: 0, value: null },
    });
    expect(report.fullContextOverflow?.questionIds).toEqual([
      correction.id,
      historical.id,
      deleted.id,
    ]);
    expect(report.fullContextOverflow?.rows[0]?.metrics.abstentionAccuracy).toEqual({
      numerator: 3,
      denominator: 3,
      value: 1,
    });
  });

  it("preserves the report shape when no overflow is declared", () => {
    expect(compareMemoryRuns(input())).not.toHaveProperty("fullContextOverflow");
    expect(compareMemoryRuns(withOverflow())).toEqual(compareMemoryRuns(input()));
  });

  it.each([
    ["a duplicate overflow question", () => withOverflow(correction.id, correction.id)],
    ["an unselected overflow question", () => withOverflow("database-before-correction")],
    [
      "a full-context answer for an overflowing question",
      () => ({
        ...input(),
        fullContextOverflowQuestionIds: [correction.id],
      }),
    ],
    [
      "a missing answer from another baseline",
      () => {
        const data = withOverflow(correction.id);
        data.runs.find(({ method }) => method === "mem0-style")!.annotations.questions.shift();
        return data;
      },
    ],
    [
      "a full-context omission beyond the declared overflow",
      () => {
        const data = withOverflow(correction.id);
        data.runs.find(({ method }) => method === "full-context")!.annotations.questions.pop();
        return data;
      },
    ],
    [
      "a same-length full-context swap of a fitting and overflowing question",
      () => {
        const data = withOverflow(correction.id);
        data.runs.find(({ method }) => method === "full-context")!.annotations.questions[0] =
          input().runs[0]!.annotations.questions[0]!;
        return data;
      },
    ],
    [
      "gold drift on an overflowing question",
      () => {
        const data = withOverflow(correction.id);
        data.runs[0]!.annotations.questions[0]!.staleFactIds = ["wrong-judgment"];
        return data;
      },
    ],
  ])("rejects %s", (_label, data) => {
    expect(() => compareMemoryRuns(data())).toThrow();
  });
});

function pairedInput() {
  const data = input();
  for (const run of data.runs) {
    run.annotations.questions = benchmark.projects.slice(0, 4).flatMap((project) =>
      project.questions
        .filter((q) => q.kind === "conflict")
        .map(({ id, kind, gold }) => ({
          id,
          kind,
          expected: gold.expected,
          observed: "correct",
          staleFactIds: [...gold.staleFactIds],
          recalledFactIds: ["private-label"],
        })),
    );
  }
  return data;
}

describe("paired valid-time diagnostics", () => {
  it("separates answering both dates from recalling each date's gold fact at the same cutoff", () => {
    const data = input();
    for (const run of data.runs) {
      run.annotations.questions = benchmark.projects.slice(0, 4).flatMap((project) =>
        project.questions.slice(1, 3).map(({ id, kind, gold }) => ({
          id,
          kind,
          expected: gold.expected,
          observed: "correct",
          staleFactIds: [...gold.staleFactIds],
          recalledFactIds: ["private-label"],
        })),
      );
    }
    const grades = data.runs[0]!.annotations.questions;
    grades[0]!.recalledFactIds.push("database-replacement", "database-initial");
    grades[1]!.recalledFactIds.push("database-initial");
    grades[2]!.observed = "abstain";
    grades[2]!.recalledFactIds.push("package-manager-initial");
    grades[3]!.recalledFactIds.push("package-manager-replacement");
    grades[5]!.observed = "incorrect";
    grades[5]!.recalledFactIds.push("job-queue-initial");
    grades[6]!.observed = "incorrect";
    grades[7]!.observed = "abstain";
    grades[6]!.recalledFactIds.push("ci-platform-replacement");
    for (const run of data.runs) run.annotations.questions.reverse();
    data.runs.reverse();
    const result = compareMemoryRuns(data);
    expect(result.temporalPairs.map((row) => row.method)).toEqual(methods);
    expect(result.temporalPairs[0]).toEqual({
      method: "mnemic",
      bothCorrectRate: { numerator: 1, denominator: 4, value: 0.25 },
      bothGoldRecalledRate: { numerator: 1, denominator: 4, value: 0.25 },
      bothCorrectIds: ["database-historical"],
      historicalOnlyCorrectIds: ["package-manager-historical"],
      recentOnlyCorrectIds: ["job-queue-historical"],
      neitherCorrectIds: ["ci-platform-historical"],
      missingHistoricalGoldIds: ["package-manager-historical", "ci-platform-historical"],
      missingRecentGoldIds: ["package-manager-historical", "job-queue-historical"],
    });
    expect(result.temporalPairs[1]!.bothCorrectRate.value).toBe(1);
    expect(result.temporalPairs[1]!.bothGoldRecalledRate.value).toBe(0);
    expect(result.rows[0]!.metrics.temporalAccuracy.value).toBe(0.5);
    expect(result.rows[0]!.metrics.staleRecallRate.numerator).toBe(2);
    expect(JSON.stringify(result)).not.toMatch(
      /private-label|database-initial|database-replacement/,
    );
  });

  it("does not pair the earlier cutoff or a different project's correction with a historical probe", () => {
    const data = input();
    for (const { annotations } of data.runs) {
      annotations.questions[0]!.id = "package-manager-after-correction";
      annotations.questions[0]!.staleFactIds = ["package-manager-initial"];
      annotations.questions.push({
        ...annotations.questions[0]!,
        id: "database-before-correction",
        staleFactIds: [],
      });
    }
    const empty = { numerator: 0, denominator: 0, value: null };
    for (const row of compareMemoryRuns(data).temporalPairs) {
      expect(row.bothCorrectRate).toEqual(empty);
      expect(row.bothGoldRecalledRate).toEqual(empty);
      expect(row.missingHistoricalGoldIds).toEqual([]);
    }
  });

  it.each([[correction.id], [historical.id], [correction.id, historical.id]])(
    "moves the entire pair to overflow (case %#)",
    (...ids) => {
      const result = compareMemoryRuns(withOverflow(...ids));
      for (const row of result.temporalPairs) expect(row.bothCorrectRate.value).toBeNull();
      const overflow = result.fullContextOverflow!;
      expect(overflow.questionIds).toEqual(ids);
      expect(overflow.temporalPairs.map((row) => row.method)).toEqual(
        methods.filter((m) => m !== "full-context"),
      );
      for (const row of overflow.temporalPairs) expect(row.bothCorrectIds).toEqual([historical.id]);
    },
  );
});

describe("paired correction diagnostics", () => {
  it("distinguishes opposite transitions at the same conflict accuracy and separates stale exposure", () => {
    const data = pairedInput();
    const [native, other] = data.runs;
    const grades = native!.annotations.questions;
    grades[1]!.recalledFactIds.push("database-initial", "database-replacement");
    grades[3]!.observed = "incorrect";
    grades[4]!.observed = "abstain";
    grades[6]!.observed = "incorrect";
    grades[7]!.observed = "abstain";
    grades[7]!.recalledFactIds.push("ci-platform-initial");
    for (const q of other!.annotations.questions) {
      if (q.id.endsWith("-before-correction")) q.observed = "incorrect";
    }
    for (const run of data.runs) run.annotations.questions.reverse();
    data.runs.reverse();
    const report = compareMemoryRuns(data);
    expect(
      report.rows.slice(0, 2).map((row) => row.metrics.conflictResolutionAccuracy.value),
    ).toEqual([0.5, 0.5]);
    expect(report.correctionPairs.map((row) => row.method)).toEqual(methods);
    expect(report.correctionPairs[0]).toEqual({
      method: "mnemic",
      bothCorrectRate: { numerator: 1, denominator: 4, value: 0.25 },
      bothCorrectIds: ["database-after-correction"],
      beforeOnlyCorrectIds: ["package-manager-after-correction"],
      afterOnlyCorrectIds: ["job-queue-after-correction"],
      neitherCorrectIds: ["ci-platform-after-correction"],
      staleExposureRate: { numerator: 2, denominator: 4, value: 0.5 },
      staleAfterIds: ["database-after-correction", "ci-platform-after-correction"],
    });
    expect(report.correctionPairs[1]!.bothCorrectRate.value).toBe(0);
    expect(report.correctionPairs[1]!.afterOnlyCorrectIds).toHaveLength(4);
    expect(JSON.stringify(report)).not.toMatch(
      /private-label|database-initial|database-replacement/,
    );
  });

  it("keeps a pair together when either or both questions overflow full context", () => {
    const data = pairedInput();
    const overflow = [
      "database-before-correction",
      "package-manager-after-correction",
      "job-queue-before-correction",
      "job-queue-after-correction",
    ];
    const full = data.runs.find((run) => run.method === "full-context")!;
    full.annotations.questions = full.annotations.questions.filter((q) => !overflow.includes(q.id));
    const report = compareMemoryRuns({ ...data, fullContextOverflowQuestionIds: overflow });
    for (const row of report.correctionPairs) {
      expect(row.bothCorrectIds).toEqual(["ci-platform-after-correction"]);
      expect(row.bothCorrectRate).toEqual({ numerator: 1, denominator: 1, value: 1 });
    }
    const rows = report.fullContextOverflow!.correctionPairs;
    expect(rows.map((row) => row.method)).toEqual(methods.filter((m) => m !== "full-context"));
    for (const row of rows) {
      expect(row.bothCorrectIds).toEqual([
        "database-after-correction",
        "package-manager-after-correction",
        "job-queue-after-correction",
      ]);
      expect(row.bothCorrectRate).toEqual({ numerator: 3, denominator: 3, value: 1 });
    }
  });

  it("never pairs across projects, historical lookups or incomplete selections", () => {
    const data = input();
    for (const run of data.runs) {
      run.annotations.questions.push({
        ...run.annotations.questions[0]!,
        id: "package-manager-before-correction",
        staleFactIds: [],
      });
    }
    const report = compareMemoryRuns(data);
    for (const row of report.correctionPairs) {
      expect(row.bothCorrectRate).toEqual({ numerator: 0, denominator: 0, value: null });
      expect(row.staleExposureRate).toEqual({ numerator: 0, denominator: 0, value: null });
      expect(row.staleAfterIds).toEqual([]);
    }
  });
});

describe("post-deletion diagnostics", () => {
  it("separates abstention from exposure to withdrawn facts in benchmark order", () => {
    const data = input();
    for (const run of data.runs) {
      run.annotations.questions = benchmark.projects
        .slice(0, 6)
        .flatMap(({ id: project, questions }) => {
          const answered =
            run.method === "mnemic" && ["package-manager", "ci-platform"].includes(project);
          const exposed =
            run.method === "mnemic" &&
            ["database", "package-manager", "ui-framework"].includes(project);
          return questions.map(({ id, kind, gold }) => ({
            id,
            kind,
            expected: gold.expected,
            observed: answered ? "incorrect" : "abstain",
            staleFactIds: [...gold.staleFactIds],
            recalledFactIds: exposed
              ? [...gold.staleFactIds.slice(project === "ui-framework" ? 1 : 0), "private-fact"]
              : ["private-fact"],
          }));
        })
        .reverse();
    }
    data.runs.reverse();
    const report = compareMemoryRuns(data);
    expect(report.postDeletion.map((row) => row.method)).toEqual(methods);
    expect(report.postDeletion[0]).toEqual({
      method: "mnemic",
      abstentionAccuracy: { numerator: 4, denominator: 6, value: 2 / 3 },
      staleExposureRate: { numerator: 3, denominator: 6, value: 0.5 },
      abstainedWithStaleIds: ["database-after-deletion", "ui-framework-after-deletion"],
      abstainedWithoutStaleIds: ["job-queue-after-deletion", "css-tooling-after-deletion"],
      answeredWithStaleIds: ["package-manager-after-deletion"],
      answeredWithoutStaleIds: ["ci-platform-after-deletion"],
    });
    for (const row of report.postDeletion.slice(1)) {
      expect(row.abstentionAccuracy).toEqual({ numerator: 6, denominator: 6, value: 1 });
      expect(row.staleExposureRate).toEqual({ numerator: 0, denominator: 6, value: 0 });
    }
    expect(JSON.stringify(report)).not.toContain("private-fact");
  });

  it("keeps fitting and overflowing deletion questions separate across methods", () => {
    const data = withOverflow(deleted.id);
    const second = benchmark.projects[1]!.questions.find((q) => q.id.endsWith("-after-deletion"))!;
    for (const run of data.runs) {
      run.annotations.questions.push({
        id: second.id,
        kind: second.kind,
        expected: "abstain",
        observed: "incorrect",
        staleFactIds: [...second.gold.staleFactIds],
        recalledFactIds: [],
      });
    }
    const report = compareMemoryRuns(data);
    expect(report.postDeletion).toHaveLength(6);
    for (const row of report.postDeletion) {
      expect(row.answeredWithoutStaleIds).toEqual(["package-manager-after-deletion"]);
      expect(row.abstentionAccuracy).toEqual({ numerator: 0, denominator: 1, value: 0 });
    }
    const overflow = report.fullContextOverflow!.postDeletion;
    expect(overflow.map((row) => row.method)).toEqual(methods.filter((m) => m !== "full-context"));
    for (const row of overflow) {
      expect(row.abstainedWithoutStaleIds).toEqual([deleted.id]);
      expect(row.abstentionAccuracy).toEqual({ numerator: 1, denominator: 1, value: 1 });
      expect(row.staleExposureRate).toEqual({ numerator: 0, denominator: 1, value: 0 });
    }
  });

  it.each([{ ids: [deleted.id] }, { ids: [deleted.id, historical.id, correction.id] }])(
    "leaves a cohort without deletion probes unmeasured when $ids overflow",
    ({ ids }) => {
      const report = compareMemoryRuns(withOverflow(...ids));
      expect(report.postDeletion).toHaveLength(6);
      for (const row of report.postDeletion) {
        expect(row.abstentionAccuracy).toEqual({ numerator: 0, denominator: 0, value: null });
        expect(row.staleExposureRate).toEqual({ numerator: 0, denominator: 0, value: null });
      }
    },
  );

  it.each(["database-initial", "database-replacement"])(
    "rejects omitting %s from the deletion gold labels",
    (missing) => {
      const data = input();
      for (const run of data.runs) {
        const probe = run.annotations.questions.find((q) => q.id === deleted.id)!;
        probe.staleFactIds = probe.staleFactIds.filter((id) => id !== missing);
      }
      expect(() => compareMemoryRuns(data)).toThrow("INCOMPATIBLE_COMPARISON_GOLD");
    },
  );
});

describe("comparison command", () => {
  function execute(input: string, ...args: string[]) {
    return spawnSync(
      process.execPath,
      ["--import", "tsx", "scripts/compare-memory-runs.ts", ...args],
      {
        cwd: fileURLToPath(new URL("..", import.meta.url)),
        input,
        encoding: "utf8",
        timeout: 10_000,
      },
    );
  }

  it("preserves the all-overflow split in CSV without giving full context any graded probes", () => {
    const data = withOverflow(correction.id, historical.id, deleted.id);
    const result = execute(JSON.stringify(data), "--csv");
    expect(result.status).toBe(0);
    const [header, ...rows] = result.stdout
      .trimEnd()
      .split("\r\n")
      .map((line) => line.slice(1, -1).split('","'));
    expect(rows).toHaveLength(6);
    for (const row of rows) {
      const skipped = row[0] === "full-context";
      expect(row[header!.indexOf("fit_questions")]).toBe("0");
      expect(row[header!.indexOf("fit_temporal_accuracy")]).toBe("");
      expect(row[header!.indexOf("overflow_questions")]).toBe(skipped ? "0" : "3");
      expect(row[header!.indexOf("overflow_temporal_accuracy")]).toBe(skipped ? "" : "1");
      expect(row[header!.indexOf("overflow_abstention_accuracy_denominator")]).toBe(
        skipped ? "" : "3",
      );
    }
  });

  it("rejects bad CSV options and inconsistent gold without output", () => {
    const data = input();
    const badArgs = execute(JSON.stringify(data), "--csv", "PRIVATE");
    data.runs.at(-1)!.annotations.questions[0]!.staleFactIds = [];
    for (const result of [badArgs, execute(JSON.stringify(data), "--csv")]) {
      expect(result.status).toBe(1);
      expect(result.stdout).toBe("");
      expect(result.stderr).toBe("INVALID_MEMORY_RUN_COMPARISON\n");
    }
  });

  it("writes a single JSON comparison report", () => {
    const result = execute(JSON.stringify(input()));
    expect(result.status).toBe(0);
    expect(result.stderr).toBe("");
    expect(JSON.parse(result.stdout).rows).toHaveLength(6);
    expect(JSON.parse(result.stdout).temporalPairs[0].bothCorrectIds).toEqual([historical.id]);
  });

  it("reports complete pairs via the offline comparison command", () => {
    const result = execute(JSON.stringify(pairedInput()));
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout).correctionPairs[0].bothCorrectRate).toEqual({
      numerator: 4,
      denominator: 4,
      value: 1,
    });
  });

  it("reports abstention despite exposure to just the initial choice", () => {
    const data = input();
    data.runs[0]!.annotations.questions.find((q) => q.id === deleted.id)!.recalledFactIds = [
      "database-initial",
    ];
    const result = execute(JSON.stringify(data));
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout).postDeletion[0]).toMatchObject({
      method: "mnemic",
      abstainedWithStaleIds: [deleted.id],
      staleExposureRate: { numerator: 1, denominator: 1, value: 1 },
    });
  });

  it("rejects malformed input without echoing its contents", () => {
    const result = execute("private-input");
    expect(result.status).toBe(1);
    expect(result.stderr).toBe("INVALID_MEMORY_RUN_COMPARISON\n");
    expect(result.stdout).toBe("");
  });
});
