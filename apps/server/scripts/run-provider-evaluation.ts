import { isAbsolute } from "node:path";
import { drizzle } from "drizzle-orm/postgres-js";
import { z } from "zod";
import { parseMasterKey } from "../src/providers/crypto.js";
import { loadLocalTokenizer } from "../src/retrieval/local-tokenizer.js";
import type { Message } from "./benchmark-answer.js";
import { planMemoryBenchmark } from "./benchmark-preflight.js";
import { readEvaluationInput } from "./evaluation-cli.js";
import { openEvaluationDb } from "./local-evaluation-db.js";
import { planSurvivalRun } from "./survival-preflight.js";

const asset = z.string().refine(isAbsolute);
// Bound template overhead before replay so it cannot overflow an otherwise safe token count.
const framing = z
  .number()
  .int()
  .min(0)
  .max(2 ** 31 - 1);
const tokenizerSchema = z
  .object({
    modelId: z.string().min(1),
    tokenizerFile: asset,
    tokenizerConfigFile: asset,
    perMessageTokens: framing,
    replyTokens: framing,
  })
  .strict();

function counter(modelId: string) {
  const binding = tokenizerSchema.parse(JSON.parse(process.env.MNEMIC_EVAL_TOKENIZER_JSON ?? ""));
  if (binding.modelId !== modelId) throw Error("TOKENIZER_MODEL_MISMATCH");
  const count = loadLocalTokenizer(binding.tokenizerFile, binding.tokenizerConfigFile);
  return (messages: readonly Message[]) =>
    messages.reduce(
      (sum, m) => sum + binding.perMessageTokens + count(m.role) + count(m.content),
      binding.replyTokens,
    );
}

function preflight(mode: "benchmark" | "survival", input: unknown) {
  if (mode === "benchmark") {
    const plan = planMemoryBenchmark(input);
    if (plan.budget.limit === null || plan.budget.minimum.shortfall) throw Error("INVALID_BUDGET");
    return plan.options;
  }
  const { options, calls } = planSurvivalRun(input);
  // Even when every prompt overflows, every visible message is extracted
  // and the vector control embeds each visible session and query.
  const minimum =
    calls.mnemic.extractionFirstAttempts +
    calls.vectorMemory.sessionEmbeddings +
    calls.vectorMemory.queryEmbeddings;
  if (!options.maxModelCalls || options.maxModelCalls < minimum) throw Error("INVALID_BUDGET");
  return options;
}

async function execute(mode: "benchmark" | "survival") {
  const options = preflight(mode, await readEvaluationInput());
  const providerName = process.env.MNEMIC_EVAL_PROVIDER;
  if (!providerName?.trim()) throw Error("MISSING_PROVIDER");
  const countInputTokens = counter(options.generationModel);
  // Keep stdout a single JSON artifact even if the SDK or telemetry warns.
  process.env.LOG_LEVEL = "silent";
  globalThis.AI_SDK_LOG_WARNINGS = false;
  const { runProviderBenchmark, runProviderSurvivalPair } = await import("./provider-benchmark.js");
  const run = mode === "benchmark" ? runProviderBenchmark : runProviderSurvivalPair;
  const masterKey = parseMasterKey(process.env.MNEMIC_EVAL_MASTER_KEY ?? "");
  try {
    const client = openEvaluationDb(process.env.MNEMIC_EVAL_DATABASE_URL, "mnemic_eval");
    try {
      const pricingJson = process.env.MNEMIC_USAGE_PRICES_JSON;
      const rerankerProviderId = process.env.MNEMIC_EVAL_RERANKER_PROVIDER_ID;
      return await run(options, {
        db: drizzle(client),
        masterKey,
        providerName,
        countInputTokens,
        ...(pricingJson !== undefined ? { pricingJson } : {}),
        ...(rerankerProviderId !== undefined ? { rerankerProviderId } : {}),
      });
    } finally {
      await client.end({ timeout: 5 });
    }
  } finally {
    masterKey.fill(0);
  }
}

const [mode, consent] = process.argv.slice(2);
if (
  process.argv.length !== 4 ||
  (mode !== "benchmark" && mode !== "survival") ||
  consent !== "--allow-billable"
) {
  process.stderr.write("USAGE: eval:provider <benchmark|survival> --allow-billable\n");
  process.exitCode = 1;
} else {
  try {
    const report = await execute(mode);
    process.stdout.write(JSON.stringify(report) + "\n");
  } catch (error) {
    const reason = error instanceof Error ? error.message : "";
    const code =
      reason === "BENCHMARK_MODEL_CALL_BUDGET_EXHAUSTED" ||
      reason === "SURVIVAL_MODEL_CALL_BUDGET_EXHAUSTED"
        ? reason
        : "PROVIDER_EVALUATION_FAILED";
    process.stderr.write(code + "\n");
    process.exitCode = 1;
  }
}
