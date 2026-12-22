import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { salienceCurves } from "../scripts/salience-curves.js";

const input = {
  initialSalience: 0.8,
  halfLifeDays: { progress: 7, decision: 90, preference: 30 },
  elapsedDays: [0, 7, 30, 90],
};

function execute(data: unknown, ...args: string[]) {
  return spawnSync(
    process.execPath,
    ["--import", "tsx", "scripts/export-salience-curves.ts", ...args],
    {
      cwd: fileURLToPath(new URL("..", import.meta.url)),
      input: JSON.stringify(data),
      encoding: "utf8",
      timeout: 10_000,
    },
  );
}

it("exports all four series in day order with the exact policy and no accumulated rounding", () => {
  const result = execute(input);
  expect(result.status).toBe(0);
  expect(result.stderr).toBe("");
  const report = JSON.parse(result.stdout);
  expect(report.model).toBe("exponential-v1");
  expect(report.initialSalience).toBe(0.8);
  expect(report.rows).toHaveLength(16);
  expect(report.rows.slice(0, 4)).toEqual([
    { elapsedDays: 0, type: "fact", halfLifeDays: null, salience: 0.8 },
    { elapsedDays: 0, type: "decision", halfLifeDays: 90, salience: 0.8 },
    { elapsedDays: 0, type: "preference", halfLifeDays: 30, salience: 0.8 },
    { elapsedDays: 0, type: "progress", halfLifeDays: 7, salience: 0.8 },
  ]);
  expect(report.rows[7]).toEqual({
    elapsedDays: 7,
    type: "progress",
    halfLifeDays: 7,
    salience: 0.4,
  });
  expect(report.rows[10].salience).toBe(0.4);
  expect(report.rows[13].salience).toBe(0.4);
  expect(report.rows[15].salience).toBeGreaterThan(0);
  expect(report.rows[15].salience).toBeLessThan(0.00011);
  const sparse = salienceCurves({ ...input, elapsedDays: [90] });
  expect(sparse.rows).toEqual(report.rows.slice(-4));
});

it("round-trips the same samples and parameters through a tidy CSV with no fabricated fact rate", () => {
  const data = { ...input, elapsedDays: [0, 3.5, 90] };
  const csv = execute(data, "--csv");
  expect(csv.status).toBe(0);
  expect(csv.stderr).toBe("");
  const [header, ...lines] = csv.stdout.trimEnd().split("\r\n");
  expect(header).toBe("model,elapsed_days,type,half_life_days,initial_salience,salience");
  expect(lines[0]).toBe("exponential-v1,0,fact,,0.8,0.8");
  expect(lines).toHaveLength(12);
  const report = salienceCurves(data);
  for (const [i, line] of lines.entries()) {
    const row = report.rows[i]!;
    expect(line.split(",")).toEqual([
      report.model,
      String(row.elapsedDays),
      row.type,
      String(row.halfLifeDays ?? ""),
      String(report.initialSalience),
      String(row.salience),
    ]);
  }
});

it("accepts a bounded series including zero salience", () => {
  const result = execute(
    { ...input, initialSalience: 0, elapsedDays: Array.from({ length: 1001 }, (_, i) => i) },
    "--csv",
  );
  expect(result.status).toBe(0);
  const lines = result.stdout.trimEnd().split("\r\n");
  expect(lines).toHaveLength(4005);
  expect(lines.at(-1)).toBe("exponential-v1,1000,progress,7,0,0");
});

it.each([
  { elapsedDays: [] },
  { elapsedDays: [-1] },
  { elapsedDays: [0, 1, 1] },
  { elapsedDays: [2, 1] },
  { elapsedDays: [0, "PRIVATE"] },
  { elapsedDays: Array.from({ length: 1002 }, (_, i) => i) },
  { initialSalience: null },
  { initialSalience: 1.1 },
  { halfLifeDays: { decision: 90, preference: 7, progress: 7 } },
  { halfLifeDays: { ...input.halfLifeDays, fact: 365 } },
  { confidence: 1 },
  { text: "PRIVATE" },
])("rejects invalid curve request %#", (patch) => {
  expect(() => salienceCurves({ ...input, ...patch })).toThrow();
});

it("rejects an oversized time axis before inspecting individual days", () => {
  const elapsedDays = new Array(1002);
  Object.defineProperty(elapsedDays, 0, {
    get() {
      throw Error("unexpected traversal");
    },
  });
  expect(() => salienceCurves({ ...input, elapsedDays })).toThrow(/^INVALID_SALIENCE_CURVES$/);
});

it("rejects a bad final sample without partial output or raw values", () => {
  const result = execute({ ...input, elapsedDays: [0, 1, "PRIVATE"] }, "--csv");
  expect(result.status).toBe(1);
  expect(result.stdout).toBe("");
  expect(result.stderr).toBe("INVALID_SALIENCE_CURVES\n");
});

it("rejects unexpected switches without echoing arguments", () => {
  const result = execute(input, "--csv", "PRIVATE");
  expect(result.status).toBe(1);
  expect(result.stdout).toBe("");
  expect(result.stderr).toBe("INVALID_SALIENCE_CURVES\n");
});
