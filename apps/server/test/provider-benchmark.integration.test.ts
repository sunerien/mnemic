import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { openEvaluationDb } from "../scripts/local-evaluation-db.js";
import { prepareSurvivalReview, scoreSurvivalPair } from "../scripts/survival-pair-scoring.js";
import { runProviderBenchmark, runProviderSurvivalPair } from "../scripts/provider-benchmark.js";
import { buildMemoryBenchmark } from "../scripts/memory-benchmark.js";
import {
  buildMemoryBenchmarkReport,
  prepareMemoryBenchmarkReview,
} from "../scripts/memory-benchmark-review.js";
import { createProvider } from "../src/providers/repository.js";
import { setupTestDb, type TestDb } from "./db-helper.js";
import { writeBudgetTokenizerFixture } from "./fixtures/budget-tokenizer.js";
import { candidate } from "./fixtures/durable-models.js";
import { TEST_MASTER_KEY } from "./test-keys.js";

type Call = {
  model: string;
  temperature?: number;
  seed?: number;
  messages?: { role: string; content: string }[];
  input?: string[];
};
const calls: Call[] = [];
let fault = "";
function responseText(call: Call) {
  if (call.model === "answer-v1") return "Insufficient evidence";
  const instruction = call.messages?.[0]?.content;
  if (instruction?.includes("Classify"))
    return fault === "target"
      ? '{"operation":"DELETE","targetId":"foreign"}'
      : '{"operation":"ADD"}';
  if (instruction?.includes("Extract distinct"))
    return fault === "invalid" ? "bad-private-json" : '["selected fact"]';
  if (
    fault === "survival" &&
    call.messages?.at(-1)?.content.includes("Session 7: The team approved PostgreSQL")
  )
    return JSON.stringify([candidate({ valid_time: "2026-01-07" })]);
  if (fault === "index" && calls.length === 1)
    return JSON.stringify([candidate({ valid_time: "2026-01-01" })]);
  return "[]";
}
const server = createServer(async (req, res) => {
  let raw = "";
  for await (const part of req) raw += part;
  const call: Call = JSON.parse(raw);
  calls.push(call);
  if (fault === "drift" && calls.length === 2) {
    await t.sql`update provider_configs set models = jsonb_set(models,'{embedding}','"changed"') where name=${providerName}`;
  }
  const chat = call.model === "answer-v1";
  const failed = (chat && fault === "http") || (fault === "embed" && calls.length === 3);
  const status = fault === "embed" ? 400 : 503;
  res.writeHead(failed ? status : 200, { "content-type": "application/json" });
  if (failed) return res.end(JSON.stringify({ error: { message: "private-error-body" } }));
  if (req.url === "/embeddings")
    return res.end(
      JSON.stringify({
        data: [
          {
            embedding: Array.from(
              {
                length:
                  (fault === "dimension" && calls.length === 3) || fault === "bad-vector"
                    ? 64
                    : 1024,
              },
              (_, i) => (i === 0 && !(fault === "zero" && calls.length === 3) ? 1 : 0),
            ),
          },
        ],
        usage: { prompt_tokens: 3 },
      }),
    );
  const content = responseText(call);
  res.end(
    JSON.stringify({
      model: call.model,
      choices: [
        {
          finish_reason: chat && fault === "partial" ? "length" : "stop",
          message: { role: "assistant", content },
        },
      ],
      usage: {
        prompt_tokens: 10,
        completion_tokens: 4,
        prompt_tokens_details: { cached_tokens: 2 },
        ...(fault === "unknown" ? {} : { total_tokens: 17 }),
      },
    }),
  );
});
let t: TestDb;
const providerName = "offline-benchmark";
const models = { chat: "answer-v1", embedding: "embed-v1", extraction: "write-v1" };
const options = {
  questionIds: ["database-before-correction"],
  generationModel: models.chat,
  extractionModel: models.extraction,
  embeddingModel: models.embedding,
  mem0ExtractionModel: models.extraction,
  mem0ClassificationModel: models.extraction,
  seed: 42,
  windowSessionCount: 1,
  candidateLimit: 2,
  topK: 1,
  inputTokenBudget: 512,
  maxModelCalls: 19,
};
const survival = {
  questionIds: ["database-at-50-session-7-choice"],
  generationModel: models.chat,
  extractionModel: models.extraction,
  embeddingModel: models.embedding,
  topK: 1,
  inputTokenBudget: 512,
  seed: 73,
  maxModelCalls: 104,
};

const pricingJson = JSON.stringify({
  currency: "USD",
  rates: Object.entries(models).map(([slot, model_id]) => ({
    slot,
    model_id,
    provider_name: providerName,
    effective_from: "2020-01-01T00:00:00Z",
    input_per_million: "1",
    output_per_million: "2",
    ...(slot === "embedding" ? {} : { cached_input_per_million: "0.5" }),
  })),
});
function deps() {
  return {
    db: t.db,
    masterKey: TEST_MASTER_KEY,
    providerName,
    countInputTokens: vi.fn(() => 30),
    pricingJson,
  };
}
beforeAll(async () => {
  t = await setupTestDb({ isolated: true });
  await new Promise<void>((resolve, reject) =>
    server.once("error", reject).listen(0, "127.0.0.1", resolve),
  );
  const address = server.address();
  if (!address || typeof address === "string") throw Error("Expected TCP");
  await createProvider(t.db, TEST_MASTER_KEY, {
    name: providerName,
    protocol: "openai-compatible",
    baseUrl: "http://127.0.0.1:" + address.port,
    apiKey: "offline-private-key",
    models,
  });
}, 180000);
beforeEach(() => {
  calls.length = 0;
  fault = "";
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await t?.close();
});

it("runs six measured methods through one saved provider and reconciles SDK calls with the report", async () => {
  const source = deps();
  const result = await runProviderBenchmark(options, source);
  expect(result.run.modelCallBudget).toEqual({ used: 19, limit: 19 });
  expect(calls).toHaveLength(19);
  expect(source.countInputTokens).toHaveBeenCalledTimes(6);
  const language = calls.filter((c) => c.messages);
  expect(language).toHaveLength(12);
  for (const call of language) expect(call).toMatchObject({ temperature: 0, seed: 42 });
  expect(result.sdkCoverage).toBe("complete");
  expect(result.usage).toMatchObject({
    mnemic: { totalTokens: "54", estimatedCost: { currency: "USD", amount: "0.000054000000" } },
    "no-memory": { totalTokens: "17", estimatedCost: { amount: "0.000017000000" } },
    "vector-memory": { totalTokens: "26", estimatedCost: { amount: "0.000026000000" } },
    "mem0-style": { totalTokens: "94", estimatedCost: { amount: "0.000094000000" } },
  });
  const [row] = result.run.mnemic.rows;
  expect(
    await t.sql`select slot from model_usage where project_id=${row!.projectId} order by slot`,
  ).toEqual([{ slot: "embedding" }, { slot: "extraction" }, { slot: "extraction" }]);
  const review = prepareMemoryBenchmarkReview(result.run);
  Object.assign(review.mnemic, { writes: [] });
  for (const r of [...review.mnemic.rows, ...review.suite.rows])
    Object.assign(r.annotation!, { observed: "abstain", recalledFactIds: [] });
  for (const w of review.suite.mem0Writes) Object.assign(w, { label: "neutral" });
  const report = buildMemoryBenchmarkReport({ ...result, review });
  expect(report.comparison.rows).toHaveLength(6);
  expect(JSON.stringify(result)).not.toMatch(/offline-private-key|127\.0\.0\.1/);
});

it("preserves every visible message in full context and sends only ranked candidates for classification", async () => {
  const result = await runProviderBenchmark(
    { ...options, questionIds: ["database-after-correction"], maxModelCalls: 70 },
    deps(),
  );
  const project = buildMemoryBenchmark().projects[0]!;
  const text = project.sessions.slice(0, 3).flatMap((s) => s.messages.map((m) => m.text));
  const answers = calls.filter((c) => c.model === models.chat);
  expect(answers[3]!.messages!.slice(1, -1).map((m) => m.content)).toEqual(text);
  expect(answers[1]!.messages).toHaveLength(2);
  expect(answers[2]!.messages!.slice(1, -1).map((m) => m.content)).toEqual(text.slice(-1));
  const decisions = calls.filter((c) => c.messages?.[0]?.content.includes("Classify"));
  expect(decisions).toHaveLength(3);
  expect(JSON.parse(decisions[1]!.messages![1]!.content)).toEqual({
    fact: "selected fact",
    candidates: [{ id: "memory-1", text: "selected fact" }],
  });
  expect(result.run.suite.writeReplay[0]!.sessions).toHaveLength(3);
});

it.each([
  "generationModel",
  "embeddingModel",
  "extractionModel",
  "mem0ExtractionModel",
  "mem0ClassificationModel",
])("rejects a mismatched %s before replay", async (key) => {
  const before = await t.sql`select count(*) from projects`;
  await expect(runProviderBenchmark({ ...options, [key]: "different" }, deps())).rejects.toThrow(
    "BENCHMARK_PROVIDER_MISMATCH",
  );
  expect(calls).toHaveLength(0);
  expect(await t.sql`select count(*) from projects`).toEqual(before);
});

it("requires a finite budget, explicit provider and local token counter before invoking a model", async () => {
  await expect(
    runProviderBenchmark({ ...options, maxModelCalls: undefined }, deps()),
  ).rejects.toThrow();
  await expect(runProviderBenchmark(options, { ...deps(), providerName: "" })).rejects.toThrow();
  const missing = deps();
  Reflect.deleteProperty(missing, "countInputTokens");
  await expect(runProviderBenchmark(options, missing)).rejects.toThrow();
  expect(calls).toHaveLength(0);
});
it("stops exactly at the shared call limit", async () => {
  await expect(runProviderBenchmark({ ...options, maxModelCalls: 13 }, deps())).rejects.toThrow(
    "BENCHMARK_MODEL_CALL_BUDGET_EXHAUSTED",
  );
  expect(calls).toHaveLength(13);
});
it("retains exact prices without manufacturing missing totals", async () => {
  fault = "unknown";
  const measured = await runProviderBenchmark(options, deps());
  expect(measured.usage.mnemic).toMatchObject({
    totalTokens: null,
    estimatedCost: { amount: "0.000054000000" },
  });
  expect(measured.usage["full-context"]).toMatchObject({
    totalTokens: null,
    estimatedCost: { amount: "0.000017000000" },
  });
});
it.each(["partial", "invalid", "target", "http"])(
  "rejects %s without retry or provider details",
  async (error) => {
    fault = error;
    await expect(runProviderBenchmark(options, deps())).rejects.toThrow(
      /^BENCHMARK_PROVIDER_FAILED$/,
    );
    if (error === "http" || error === "partial")
      expect(calls.filter((c) => c.model === models.chat)).toHaveLength(1);
  },
);

it("rejects invalid options without exposing their unrecognized field names", async () => {
  await expect(
    runProviderBenchmark({ ...options, "private-error-body": true }, deps()),
  ).rejects.toThrow(/^INVALID_BENCHMARK_OPTIONS$/);
  expect(calls).toHaveLength(0);
});

it.each([
  ["benchmark query", () => runProviderBenchmark(options, deps())],
  ["Survival extraction", () => runProviderSurvivalPair(survival, deps())],
] as const)("stops on a provider configuration change during %s", async (_, run) => {
  fault = "drift";
  try {
    await expect(run()).rejects.toThrow(/^BENCHMARK_PROVIDER_MISMATCH$/);
    expect(calls.map((c) => c.model)).toEqual(["write-v1", "write-v1"]);
  } finally {
    await t.sql`update provider_configs set models=jsonb_set(models,'{embedding}','"embed-v1"') where name=${providerName}`;
  }
});

it.each(["zero", "embed", "dimension"])(
  "rejects silent vector degradation after %s",
  async (error) => {
    fault = error;
    await expect(runProviderBenchmark(options, deps())).rejects.toThrow(
      /^BENCHMARK_PROVIDER_FAILED$/,
    );
    expect(calls.filter((c) => c.model === models.chat)).toHaveLength(0);
  },
);

it("keeps unpriced usage unknown while counting tokens and skipping overflowing answers", async () => {
  const { pricingJson: _unused, ...source } = deps();
  const result = await runProviderBenchmark({ ...options, inputTokenBudget: 29 }, source);
  expect(calls.some((c) => c.model === models.chat)).toBe(false);
  expect(result.run.modelCallBudget?.used).toBe(13);
  expect(result.usage["full-context"]).toEqual({ totalTokens: null, estimatedCost: null });
  expect(result.usage["vector-memory"]).toEqual({ totalTokens: "9", estimatedCost: null });
});

it("prices the most recent matching rate exactly and never invents cached embedding counts", async () => {
  const rate = {
    provider_name: providerName,
    slot: "chat",
    model_id: "answer-v1",
    input_per_million: "0.000001",
    output_per_million: "0.000001",
    effective_from: "2021-01-01T00:00:00Z",
  };
  const prices = JSON.stringify({
    currency: "USD",
    rates: [
      { ...rate, effective_from: "2099-01-01T00:00:00Z", input_per_million: "100" },
      { ...rate, effective_from: "2019-01-01T00:00:00Z", input_per_million: "2" },
      rate,
      { ...rate, slot: "embedding", model_id: "embed-v1", cached_input_per_million: "0" },
    ],
  });
  const result = await runProviderBenchmark(options, { ...deps(), pricingJson: prices });
  expect(result.usage["no-memory"]?.estimatedCost?.amount).toBe("0.000000000014");
  expect(result.usage["vector-memory"]).toEqual({ totalTokens: "26", estimatedCost: null });
});

it("allows an intentional vector ablation without suppressing baseline embeddings", async () => {
  const measured = await runProviderBenchmark(
    { ...options, mnemicFlagOverrides: { retrieval_vector: false } },
    deps(),
  );
  expect(measured.run.modelCallBudget).toEqual({ used: 18, limit: 19 });
  expect(measured.usage.mnemic?.totalTokens).toBe("51");
  expect(measured.usage["vector-memory"]?.totalTokens).toBe("26");
});

it("does not lose a shared budget rejection during query embedding", async () => {
  await expect(runProviderBenchmark({ ...options, maxModelCalls: 2 }, deps())).rejects.toThrow(
    /^BENCHMARK_MODEL_CALL_BUDGET_EXHAUSTED$/,
  );
  expect(calls).toHaveLength(2);
});

it("meters index and query embeddings once and carries the retrieved fact into the Mnemic answer", async () => {
  fault = "index";
  const measured = await runProviderBenchmark({ ...options, maxModelCalls: 20 }, deps());
  const [row] = measured.run.mnemic.rows;
  expect(row!.retrievalAbstained).toBe(false);
  expect(row!.sourceEvidenceIds).toEqual([
    buildMemoryBenchmark().projects[0]!.sessions[0]!.messages[0]!.id,
  ]);
  expect(calls.find((call) => call.model === models.chat)?.messages?.[0]?.content).toContain(
    "PostgreSQL",
  );
  expect(measured.sdkCoverage).toBe("complete");
  expect(measured.mnemicUsageBreakdown?.memory).toMatchObject({ calls: 4, totalTokens: "40" });
  expect(measured.usage.mnemic).toMatchObject({
    totalTokens: "57",
    estimatedCost: { amount: "0.000057000000" },
  });
  expect(calls).toHaveLength(20);
});

it("pairs the session 7 evidence with the vector baseline at 50, 100 and 500 and scores the measured artifact", async () => {
  fault = "survival";
  const checkpoints = [50, 100, 500];
  const ids = checkpoints.map((n) => "database-at-" + n + "-session-7-choice");
  const request = { ...survival, questionIds: [...ids].reverse(), maxModelCalls: 1013 };
  const source = deps();
  const pending = runProviderSurvivalPair(request, source);
  request.seed = 1;
  request.questionIds.length = 0;
  source.providerName = "changed";
  const pair = await pending;

  expect(pair.rows.map((r) => r.questionId)).toEqual(ids);
  expect(pair.rows.map((r) => r.mnemic.untilSessionId)).toEqual([
    "database-s50",
    "database-s100",
    "database-s500",
  ]);
  expect(new Set(pair.rows.map((r) => r.mnemic.projectId)).size).toBe(1);
  for (const row of pair.rows) {
    expect(row.mnemic.sourceEvidenceIds).toEqual(["database-s7-message"]);
    expect(row.vectorMemory.sessionIds).toEqual(["database-s1"]);
  }
  const answers = calls.filter((c) => c.model === models.chat);
  expect(answers).toHaveLength(6);
  const answeredAt: number[] = [];
  let extracted = 0;
  for (const call of calls) {
    if (call.model === models.extraction) extracted++;
    if (call.model === models.chat) answeredAt.push(extracted);
  }
  expect(answeredAt.slice(0, 3)).toEqual(checkpoints);
  expect(source.countInputTokens).toHaveBeenCalledTimes(6);
  for (const answer of answers.slice(0, 3))
    expect(answer.messages![0]!.content).toContain("PostgreSQL");
  for (const answer of answers.slice(3))
    expect(answer.messages![1]!.content).toContain("Session 1:");
  for (const call of calls.filter((c) => c.messages))
    expect(call).toMatchObject({ seed: 73, temperature: 0 });
  // One extraction and one baseline embedding per session, one indexed fact,
  // plus one query and one answer per method at each checkpoint.
  expect(calls).toHaveLength(1013);
  expect(pair.modelCallBudget).toEqual({ limit: 1013, used: 1013 });
  expect(pair.metering).toMatchObject({
    sdkCoverage: "complete",
    mnemicUsageBreakdown: {
      memory: { calls: 504, totalTokens: "8512" },
      answers: { calls: 3, totalTokens: "51" },
    },
    usage: {
      mnemic: { totalTokens: "8563", estimatedCost: { currency: "USD", amount: "0.008563000000" } },
      "vector-memory": {
        totalTokens: "1560",
        estimatedCost: { currency: "USD", amount: "0.001560000000" },
      },
    },
  });
  expect(JSON.stringify(pair)).not.toMatch(/offline-private-key|127\.0\.0\.1/);
  const review = prepareSurvivalReview(pair);
  expect(review.grades).toHaveLength(6);
  const report = scoreSurvivalPair({
    ...review,
    grades: review.grades.map((g) => ({ ...g, outcome: "abstain" })),
  });
  expect(report.metering).toEqual(pair.metering);
  expect(report.status).toBe("insufficient-data");
});

it.each(["generationModel", "embeddingModel", "extractionModel"])(
  "rejects mismatched Survival %s before writing projects",
  async (field) => {
    const before = await t.sql`select count(*) from projects`;
    await expect(
      runProviderSurvivalPair({ ...survival, [field]: "different" }, deps()),
    ).rejects.toThrow(/^BENCHMARK_PROVIDER_MISMATCH$/);
    expect(await t.sql`select count(*) from projects`).toEqual(before);
    expect(calls).toHaveLength(0);
  },
);

it.each([
  { maxModelCalls: undefined },
  { maxModelCalls: 0 },
  { mem0ExtractionModel: "private" },
  { questionIds: ["unknown"] },
  { mnemicFlagOverrides: { reranker: true } },
  { resolutionExperiment: "read", mnemicFlagOverrides: { read_time_reinforcement: true } },
])("rejects invalid Survival inputs before replay (%#)", async (override) => {
  const source = deps();
  const readKey = vi.fn(() => {
    throw Error("unexpected key access");
  });
  Object.defineProperty(source, "masterKey", { get: readKey });
  await expect(runProviderSurvivalPair({ ...survival, ...override }, source)).rejects.toThrow(
    /^INVALID_SURVIVAL_OPTIONS$/,
  );
  expect(readKey).not.toHaveBeenCalled();
  expect(calls).toHaveLength(0);
});

it.each([50, 103])(
  "stops before the next Survival request when the shared cap is %i",
  async (limit) => {
    await expect(
      runProviderSurvivalPair({ ...survival, maxModelCalls: limit }, deps()),
    ).rejects.toThrow(/^SURVIVAL_MODEL_CALL_BUDGET_EXHAUSTED$/);
    expect(calls).toHaveLength(limit);
    expect(calls.filter((c) => c.model === models.chat)).toHaveLength(limit === 50 ? 0 : 1);
  },
);

it("does not grade a degraded Survival query as a vector result", async () => {
  fault = "bad-vector";
  await expect(runProviderSurvivalPair(survival, deps())).rejects.toThrow(
    /^BENCHMARK_PROVIDER_FAILED$/,
  );
  expect(calls).toHaveLength(51);
  expect(calls.at(-1)?.model).toBe(models.embedding);
});

it("respects an explicit vector ablation and keeps baseline costs on context overflow", async () => {
  const pair = await runProviderSurvivalPair(
    { ...survival, inputTokenBudget: 29, mnemicFlagOverrides: { retrieval_vector: false } },
    deps(),
  );
  expect(pair.mnemicFlagsSnapshot.flags.retrieval_vector).toBe(false);
  expect(calls.some((c) => c.model === models.chat)).toBe(false);
  expect(pair.modelCallBudget?.used).toBe(101);
  expect(pair.metering.usage).toMatchObject({
    mnemic: { totalTokens: "850" },
    "vector-memory": { totalTokens: "153" },
  });
  expect(prepareSurvivalReview(pair).grades).toEqual([]);
});

describe("eval:provider", () => {
  let dir: string;
  let tokenizer: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "mnemic-eval-tokens-"));
    tokenizer = JSON.stringify({
      ...writeBudgetTokenizerFixture(dir),
      modelId: models.chat,
      perMessageTokens: 3,
      replyTokens: 2,
    });
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  async function command(args: string[], input: unknown, env: NodeJS.ProcessEnv = {}) {
    const child = spawn(
      process.execPath,
      ["--import", "tsx", "scripts/run-provider-evaluation.ts", ...args],
      {
        cwd: fileURLToPath(new URL("..", import.meta.url)),
        env: {
          PATH: process.env.PATH,
          DATABASE_URL: t.url,
          MNEMIC_MASTER_KEY: TEST_MASTER_KEY.toString("hex"),
          MNEMIC_EVAL_DATABASE_URL: t.url,
          MNEMIC_EVAL_MASTER_KEY: TEST_MASTER_KEY.toString("hex"),
          MNEMIC_EVAL_PROVIDER: providerName,
          MNEMIC_EVAL_TOKENIZER_JSON: tokenizer,
          MNEMIC_USAGE_PRICES_JSON: pricingJson,
          DEEPSEEK_API_KEY: "",
          DASHSCOPE_API_KEY: "",
          ...env,
        },
        timeout: 20000,
      },
    );
    let stdout = "",
      stderr = "";
    child.stdout.setEncoding("utf8").on("data", (s) => (stdout += s));
    child.stderr.setEncoding("utf8").on("data", (s) => (stderr += s));
    const status = new Promise<number | null>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", resolve);
    });
    child.stdin.end(Buffer.isBuffer(input) ? input : JSON.stringify(input));
    return { status: await status, stdout, stderr };
  }
  it("pins a local evaluation database, including an explicit IPv6 loopback and port", async () => {
    const url = "postgres://tester@[::1]:5439/mnemic_eval";
    const client = openEvaluationDb(url, "mnemic_eval");
    try {
      expect(client.options.host).toEqual(["::1"]);
      expect(client.options.port).toEqual([5439]);
      expect(client.options.database).toBe("mnemic_eval");
    } finally {
      await client.end();
    }
    expect(() => openEvaluationDb(url, "mnemic_test")).toThrow();
    for (const host of ["example.org", "127.0.0.1:0"]) {
      expect(() =>
        openEvaluationDb("postgres://tester@" + host + "/mnemic_eval", "mnemic_eval"),
      ).toThrow();
    }
  });

  const args = ["benchmark", "--allow-billable"];
  it("produces one reviewable six-method artifact with framed local counts and exact prices", async () => {
    const result = await command(args, { options });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout).not.toMatch(/offline-private-key|127\.0\.0\.1|postgres:|tokenizer\.json/);
    const measured = JSON.parse(result.stdout);
    expect(calls).toHaveLength(19);
    expect(measured.run.modelCallBudget).toEqual({ used: 19, limit: 19 });
    expect(measured.usage.mnemic.estimatedCost.amount).toBe("0.000054000000");
    expect(prepareMemoryBenchmarkReview(measured.run).suite.rows).toHaveLength(5);
    const answers = calls.filter((c) => c.model === models.chat);
    // WordPiece fixture splits on spaces. Each role is one token, plus 3 framing tokens per message and 2 for the reply.
    const full = answers[3]!.messages!;
    const count = full.reduce((n, m) => n + 4 + m.content.trim().split(/\s+/u).length, 2);
    expect(
      measured.run.suite.rows.find((r: { baseline: string }) => r.baseline === "full-context")
        .inputTokens,
    ).toBe(count);
  });

  it("keeps non-answer costs when the prompt budget rules out every generation", async () => {
    const result = await command(args, { options: { ...options, inputTokenBudget: 1 } });
    expect(result.status, result.stderr).toBe(0);
    expect(calls.some((call) => call.model === models.chat)).toBe(false);
    expect(calls).toHaveLength(13);
    expect(JSON.parse(result.stdout).run.modelCallBudget.used).toBe(13);
  });

  it("records the token counter from the loaded bytes in both review formats without paths", async () => {
    const first = await command(args, { options });
    expect(first.status, first.stderr).toBe(0);
    const { run } = JSON.parse(first.stdout);
    const expected = {
      algorithm: "role-content-v1",
      tokenizerSha256: createHash("sha256")
        .update(readFileSync(join(dir, "tokenizer.json")))
        .digest("hex"),
      tokenizerConfigSha256: createHash("sha256").update("{}").digest("hex"),
      perMessageTokens: 3,
      replyTokens: 2,
    };
    expect(run.tokenCounter).toEqual(expected);
    expect(prepareMemoryBenchmarkReview(run)).toHaveProperty("tokenCounter", expected);
    const second = await command(["survival", "--allow-billable"], { options: survival });
    expect(second.status, second.stderr).toBe(0);
    const pair = JSON.parse(second.stdout);
    const draft = prepareSurvivalReview(pair);
    expect(draft.pair).toHaveProperty("tokenCounter", expected);
    expect(scoreSurvivalPair(draft)).toHaveProperty("tokenCounter", expected);
    expect(first.stdout + second.stdout).not.toContain(dir);
  });

  it("identifies token counter assets by bytes across moves and config-only changes", async () => {
    const moved = writeBudgetTokenizerFixture(mkdtempSync(join(dir, "other-")));
    const read = async () => {
      const result = await command(
        args,
        { options },
        {
          MNEMIC_EVAL_TOKENIZER_JSON: JSON.stringify({
            ...JSON.parse(tokenizer),
            ...moved,
            perMessageTokens: 0,
            replyTokens: 1,
          }),
        },
      );
      expect(result.status, result.stderr).toBe(0);
      return JSON.parse(result.stdout).run.tokenCounter;
    };
    const first = await read();
    expect(first).toMatchObject({ perMessageTokens: 0, replyTokens: 1 });
    expect(first.tokenizerSha256).toBe(
      createHash("sha256")
        .update(readFileSync(join(dir, "tokenizer.json")))
        .digest("hex"),
    );
    appendFileSync(moved.tokenizerConfigFile, "\n");
    const second = await read();
    expect(second).toEqual({
      ...first,
      tokenizerConfigSha256: createHash("sha256").update("{}\n").digest("hex"),
    });
    expect(second.tokenizerConfigSha256).not.toBe(first.tokenizerConfigSha256);
  });

  it("runs Survival from the planner input and preserves unpriced usage", async () => {
    const result = await command(
      ["survival", "--allow-billable"],
      { options: survival },
      { MNEMIC_USAGE_PRICES_JSON: undefined },
    );
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).toBe("");
    const pair = JSON.parse(result.stdout);
    expect(prepareSurvivalReview(pair).grades).toHaveLength(2);
    expect(pair.metering.usage["vector-memory"]).toEqual({
      totalTokens: "170",
      estimatedCost: null,
    });
    expect(calls).toHaveLength(104);
  });

  it.each(
    [
      [],
      ["benchmark"],
      ["survival"],
      ["benchmark", "--allow-billable", "--allow-billable"],
      ["unknown", "--allow-billable"],
    ].map((argv) => ({ argv })),
  )("requires exact explicit billing consent %#", async ({ argv }) => {
    const result = await command(argv, { options });
    expect(result).toEqual({
      status: 1,
      stdout: "",
      stderr: "USAGE: eval:provider <benchmark|survival> --allow-billable\n",
    });
    expect(calls).toHaveLength(0);
  });

  it.each([
    { MNEMIC_EVAL_DATABASE_URL: undefined },
    { MNEMIC_EVAL_MASTER_KEY: undefined },
    { MNEMIC_EVAL_PROVIDER: undefined },
    { MNEMIC_EVAL_TOKENIZER_JSON: undefined },
    { MNEMIC_USAGE_PRICES_JSON: "private-error-body" },
  ])("refuses missing or invalid setup without server defaults or model work %#", async (env) => {
    const before = await t.sql`select count(*) from projects`;
    const result = await command(args, { options }, env);
    expect(result).toEqual({ status: 1, stdout: "", stderr: "PROVIDER_EVALUATION_FAILED\n" });
    expect(calls).toHaveLength(0);
    expect(await t.sql`select count(*) from projects`).toEqual(before);
  });

  it("rejects connection overrides, main and shared test databases", async () => {
    for (const url of [
      t.url + "?database=private",
      new URL("/mnemic", t.url).href,
      new URL("/mnemic_test", t.url).href,
    ]) {
      const result = await command(args, { options }, { MNEMIC_EVAL_DATABASE_URL: url });
      expect(result).toEqual({ status: 1, stdout: "", stderr: "PROVIDER_EVALUATION_FAILED\n" });
    }
    expect(calls).toHaveLength(0);
  });

  it("rejects an unpinned tokenizer or invalid framing before provider calls", async () => {
    for (const patch of [
      { modelId: "wrong" },
      { tokenizerFile: "relative" },
      { perMessageTokens: -1 },
      { replyTokens: 1.5 },
      { replyTokens: Number.MAX_SAFE_INTEGER },
    ]) {
      const result = await command(
        args,
        { options },
        { MNEMIC_EVAL_TOKENIZER_JSON: JSON.stringify({ ...JSON.parse(tokenizer), ...patch }) },
      );
      expect(result).toEqual({ status: 1, stdout: "", stderr: "PROVIDER_EVALUATION_FAILED\n" });
    }
    expect(calls).toHaveLength(0);
  });

  it("rejects overrides and missing or impossible caps before any billable call", async () => {
    for (const input of [
      { options, providerName: "private" },
      { options: { ...options, maxModelCalls: undefined } },
      { options: { ...options, maxModelCalls: 1 } },
      { options: { ...options, apiKey: "private" } },
      Buffer.from([255]),
    ]) {
      expect(await command(args, input)).toEqual({
        status: 1,
        stdout: "",
        stderr: "PROVIDER_EVALUATION_FAILED\n",
      });
    }
    expect(
      await command(["survival", "--allow-billable"], {
        options: { ...survival, maxModelCalls: 1 },
      }),
    ).toEqual({ status: 1, stdout: "", stderr: "PROVIDER_EVALUATION_FAILED\n" });
    expect(calls).toHaveLength(0);
  });

  it("does not retry or print a partial artifact on exhaustion", async () => {
    const result = await command(args, { options: { ...options, maxModelCalls: 13 } });
    expect(result).toEqual({
      status: 1,
      stdout: "",
      stderr: "BENCHMARK_MODEL_CALL_BUDGET_EXHAUSTED\n",
    });
    expect(calls).toHaveLength(13);
  });

  it("does not leak provider error messages", async () => {
    fault = "http";
    expect(await command(args, { options })).toEqual({
      status: 1,
      stdout: "",
      stderr: "PROVIDER_EVALUATION_FAILED\n",
    });
    expect(calls.filter((c) => c.model === models.chat)).toHaveLength(1);
  });
});
