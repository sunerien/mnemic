import { expect, it } from "vitest";
import { createSalienceDecay } from "../src/retrieval/salience-decay.js";

const days = { decision: 90, preference: 30, progress: 7 };
const sample = { type: "progress", salience: 0.8, elapsedDays: 7 };

it("preserves stable facts and halves each other type on its own schedule", () => {
  const decay = createSalienceDecay(days);
  expect(decay.project({ ...sample, type: "fact", elapsedDays: 36500 })).toBe(0.8);
  for (const [type, elapsedDays] of Object.entries(days)) {
    expect(decay.project({ ...sample, type, elapsedDays })).toBe(0.4);
    expect(decay.project({ ...sample, type, elapsedDays: elapsedDays * 2 })).toBe(0.2);
  }
  expect(decay.project({ ...sample, elapsedDays: 3.5 })).toBeCloseTo(0.565685424949238, 14);
});

it("orders the three rates without resetting a baseline on repeated reads", () => {
  const { project } = createSalienceDecay(days);
  const scores = ["fact", "decision", "preference", "progress"].map((type) =>
    project({ ...sample, type }),
  );
  for (let i = 1; i < scores.length; i++) expect(scores[i]).toBeLessThan(scores[i - 1]!);
  expect(project(sample)).toBe(0.4);
  expect(project(sample)).toBe(0.4);
  expect(sample).toEqual({ type: "progress", salience: 0.8, elapsedDays: 7 });
});

it.each(["fact", "decision", "preference", "progress"])(
  "%s never gains strength with age and distinguishes missing from zero",
  (type) => {
    const { project } = createSalienceDecay(days);
    let previous = 1;
    for (const elapsedDays of [0, 0.1, 1, 7, 28, 180, 365, 10000, Number.MAX_SAFE_INTEGER]) {
      const input = { type, elapsedDays };
      expect(project({ ...input, salience: null })).toBeNull();
      expect(project({ ...input, salience: 0 })).toBe(0);
      const value = project({ ...input, salience: 1 })!;
      if (elapsedDays === 0) expect(value).toBe(1);
      expect(value).toBeGreaterThanOrEqual(0);
      expect(value).toBeLessThanOrEqual(previous);
      previous = value;
    }
  },
);

it("captures the validated half-lives once so metadata and projected values stay aligned", () => {
  const config = { ...days };
  const decay = createSalienceDecay(config);
  config.progress = 1;
  expect(decay.halfLifeDays).toEqual({ ...days, fact: null });
  expect(Object.isFrozen(decay.halfLifeDays)).toBe(true);
  expect(decay.project(sample)).toBe(0.4);
});

it.each([
  null,
  {},
  { ...days, fact: 365 },
  { ...days, progress: 0 },
  { ...days, progress: -1 },
  { ...days, progress: "7" },
  { ...days, progress: 0.5 },
  { ...days, progress: 30 },
  { ...days, preference: 5 },
  { ...days, preference: 90 },
  { ...days, decision: 10 },
  { ...days, decision: Infinity },
  { ...days, decision: 2 ** 53 },
])("rejects invalid or unordered half-lives %#", (config) => {
  expect(() => createSalienceDecay(config)).toThrow(/^INVALID_SALIENCE_HALF_LIVES$/);
});

it.each([
  { type: "unknown" },
  { type: "constructor" },
  { elapsedDays: -0.1 },
  { elapsedDays: NaN },
  { elapsedDays: Infinity },
  { elapsedDays: "7" },
  { salience: -0.001 },
  { salience: 1.001 },
  { salience: "0.8" },
  { salience: undefined },
  { confidence: 1 },
  { importance: 1 },
])("rejects invalid inputs and unrelated scoring dimensions %#", (patch) => {
  const { project } = createSalienceDecay(days);
  expect(() => project({ ...sample, ...patch })).toThrow(/^INVALID_SALIENCE_SAMPLE$/);
});
