import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { runSurvivalVectorBaseline } from "../scripts/context-baselines.js";
import { loadEvaluationCounter } from "../scripts/evaluation-counter.js";
import { scoreSurvivalBatch } from "../scripts/survival-batch.js";
import { scoreSurvivalPair } from "../scripts/survival-pair-scoring.js";
import { writeBudgetTokenizerFixture } from "./fixtures/budget-tokenizer.js";
import { projects, submission } from "./fixtures/survival-submission.js";

let dir: string;
let binding: string;
const verify = ["--verify-context"];
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "mnemic-survival-context-"));
  binding = JSON.stringify({
    ...writeBudgetTokenizerFixture(dir),
    modelId: "offline-answer",
    perMessageTokens: 3,
    replyTokens: 2,
  });
  vi.stubEnv("MNEMIC_EVAL_TOKENIZER_JSON", binding);
});
afterAll(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

function command(input: unknown, args = verify, tokenizer = binding) {
  const mode = Array.isArray(input) ? "batch" : "pair";
  return spawnSync(
    process.execPath,
    ["--import", "tsx", "scripts/evaluate-survival-" + mode + ".ts", ...args],
    {
      cwd: fileURLToPath(new URL("..", import.meta.url)),
      encoding: "utf8",
      input: JSON.stringify(input),
      env: { ...process.env, MNEMIC_EVAL_TOKENIZER_JSON: tokenizer, DATABASE_URL: "unusable" },
    },
  );
}

function reject(input: unknown, args = verify, tokenizer = binding) {
  const out = command(input, args, tokenizer);
  expect(out.status).toBe(1);
  expect(out.stdout).toBe("");
  expect(out.stderr).toBe(
    Array.isArray(input) ? "INVALID_MEMORY_SURVIVAL_BATCH\n" : "INVALID_MEMORY_SURVIVAL_PAIR\n",
  );
}

async function replay(index: number, topK = 2, inputTokenBudget = 512) {
  const { pair, grades } = submission(index);
  const project = projects[index]!;
  const counter = loadEvaluationCounter(pair.generationModel);
  const order = new Map(project.sessions.map(({ messages }, i) => [messages[0].text, i + 1]));
  const vector = await runSurvivalVectorBaseline(
    {
      topK,
      inputTokenBudget,
      questionIds: pair.rows.map((row) => row.questionId),
    },
    {
      embed: (text) => [order.get(text) ?? 501, 1],
      answer: () => "private-vector",
      countInputTokens: counter.countInputTokens,
    },
  );
  const answered = new Set(
    vector.rows.filter((r) => r.status === "answered").map((r) => r.questionId),
  );
  const rows = pair.rows.map((row, i) => ({ ...row, vectorMemory: vector.rows[i]! }));
  return {
    pair: { ...pair, topK, inputTokenBudget, tokenCounter: counter.tokenCounter, rows },
    grades: grades.filter((grade) => grade.method === "mnemic" || answered.has(grade.questionId)),
  };
}

it("recounts generated vector prompts at 50, 100 and 500 without changing grades or disclosing text", async () => {
  const data = await replay(0);
  for (const [i, n] of [
    [0, 50],
    [3, 100],
    [6, 500],
  ] as const) {
    expect(data.pair.rows[i]!.vectorMemory.sessionIds).toEqual([
      "database-s" + (n - 1),
      "database-s" + n,
    ]);
  }
  const out = command(data);
  expect(out.status, out.stderr).toBe(0);
  expect(out.stdout).not.toMatch(/private-|Session 500|tokenizer\.json|unusable/);
  expect(JSON.parse(out.stdout)).toEqual(scoreSurvivalPair(data));
});

it("accepts a complete visible prefix when topK exceeds the cutoff and verifies overflow rows", async () => {
  const data = await replay(0, 51, 50);
  expect(data.pair.rows[0]!.vectorMemory.sessionIds).toHaveLength(50);
  expect(data.pair.rows.every((row) => row.vectorMemory.status === "context-overflow")).toBe(true);
  const out = command(data);
  expect(out.status, out.stderr).toBe(0);
  expect(JSON.parse(out.stdout)).toEqual(scoreSurvivalPair(data));
  data.pair.rows.at(-1)!.vectorMemory.inputTokens++;
  reject(data);
});

it("checks every project in a batch even when only the last input count is wrong", async () => {
  const data = [await replay(0), await replay(1)];
  const out = command(data);
  expect(out.status, out.stderr).toBe(0);
  expect(JSON.parse(out.stdout)).toEqual(scoreSurvivalBatch(data));
  data[1]!.pair.rows.at(-1)!.vectorMemory.inputTokens++;
  scoreSurvivalBatch(data);
  reject(data);
});

it.each(["count", "absent", "short", "fingerprint", "framing", "legacy"])(
  "refuses %s while preserving unverified pair scoring",
  async (kind) => {
    const data = await replay(0);
    const last = data.pair.rows.at(-1)!.vectorMemory;
    if (kind === "count") last.inputTokens++;
    if (kind === "absent") Reflect.deleteProperty(last, "sessionIds");
    if (kind === "short") {
      last.sessionIds.shift();
      const question = projects[0]!.questions.at(-1)!;
      // Recount a shortened but otherwise consistent prompt to isolate the cardinality check.
      const words = (text: string) => text.split(/\s+/).length;
      last.inputTokens =
        2 +
        3 * 4 +
        words(
          "Answer from the provided project history. If the evidence is insufficient, say so.",
        ) +
        words(projects[0]!.sessions[499]!.messages[0].text) +
        words(question.text);
    }
    if (kind === "fingerprint") data.pair.tokenCounter.tokenizerSha256 = "a".repeat(64);
    if (kind === "framing") data.pair.tokenCounter.replyTokens++;
    if (kind === "legacy") Reflect.deleteProperty(data.pair, "tokenCounter");
    const ordinary = command(data, [], "invalid");
    expect(ordinary.status, ordinary.stderr).toBe(0);
    expect(JSON.parse(ordinary.stdout)).toEqual(scoreSurvivalPair(data));
    reject(data);
  },
);

it("fails closed for wrong assets and unsupported arguments before any output", async () => {
  const data = await replay(0);
  reject(data, verify, "PRIVATE");
  reject([data], verify, binding.replace("offline-answer", "wrong-model"));
  reject(data, [...verify, ...verify]);
  reject([data], ["--verify-contex"]);
});

it("does not claim a verified pair when there are no prompts to recount", async () => {
  const data = await replay(0);
  data.pair.rows = [];
  data.grades = [];
  scoreSurvivalPair(data);
  reject(data);
});
