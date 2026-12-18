import type { z } from "zod";
import type { UsagePricing } from "../src/usage/pricing.js";
import { readUsageReport } from "../src/usage/read.js";
import type { BaselineModel } from "./context-baselines.js";
import { comparisonMethods, runUsageSchema } from "./memory-run-comparison.js";
import type { ReplayDependencies } from "./mnemic-replay.js";

type Method = (typeof comparisonMethods)[number];
type Usage = z.infer<typeof runUsageSchema>;
type Measurement<T> = { value: T; usage: Usage | null };
type MeasuredCall<T> = Measurement<T> | Promise<Measurement<T>>;
export type MeasuredModel = Pick<BaselineModel, "countInputTokens"> & {
  [K in Exclude<keyof BaselineModel, "countInputTokens">]: (
    ...args: Parameters<BaselineModel[K]>
  ) => MeasuredCall<Awaited<ReturnType<BaselineModel[K]>>>;
};

function accumulator() {
  let observed = false;
  let tokens: bigint | null = 0n;
  let cost: bigint | null = 0n;
  let currency: string | undefined;

  function add(row: Usage | null) {
    observed = true;
    const price = row?.estimatedCost;
    if (tokens === null || row?.totalTokens == null) tokens = null;
    else tokens += BigInt(row.totalTokens);
    if (cost === null || !price || (currency && currency !== price.currency)) cost = null;
    else {
      currency = price.currency;
      // Both sources use exactly twelve fractional places.
      cost += BigInt(price.amount.replace(".", ""));
    }
  }
  function summary(): Usage {
    if (!observed) return { totalTokens: null, estimatedCost: null };
    const digits = cost?.toString().padStart(13, "0");
    return {
      totalTokens: tokens?.toString() ?? null,
      estimatedCost:
        digits && currency
          ? { currency, amount: digits.slice(0, -12) + "." + digits.slice(-12) }
          : null,
    };
  }
  return { add, summary };
}

export type MeasuredVectorModel = Pick<MeasuredModel, "countInputTokens" | "answer" | "embed">;

export function createBenchmarkMeter(model: MeasuredModel) {
  const meter = createReplayMeter(model);
  function modelFor(method: Method): BaselineModel {
    return {
      ...meter.modelFor(method),
      extract: async (messages) => meter.record(method, await model.extract(messages)),
      classify: async (fact, candidates) =>
        meter.record(method, await model.classify(fact, candidates)),
    };
  }
  return { modelFor, finish: meter.finish };
}

export function createReplayMeter(model: MeasuredVectorModel) {
  const totals = new Map(comparisonMethods.map((method) => [method, accumulator()]));
  let externalCalls = 0;

  function record<T>(method: Method, { value, usage }: Measurement<T>) {
    externalCalls++;
    const result = runUsageSchema.safeParse(usage);
    totals.get(method)!.add(result.success ? result.data : null);
    return value;
  }

  function modelFor(method: Method): Pick<BaselineModel, keyof MeasuredVectorModel> {
    return {
      countInputTokens: (messages) => model.countInputTokens(messages),
      answer: async (messages) => record(method, await model.answer(messages)),
      embed: async (text) => record(method, await model.embed(text)),
    };
  }

  const from = new Date().toISOString();
  async function finish(
    replay: ReplaySource,
    run: ReplaySummary,
    admitted: number,
    prices: UsagePricing,
  ) {
    const native = totals.get("mnemic")!;
    const matched = await addReplayUsage(native.add, replay, run, from, prices);
    const complete = matched !== null && matched + externalCalls === admitted;
    if (!complete) native.add(null);
    return {
      pricingRevision: prices.revision,
      sdkCoverage: complete ? "complete" : "incomplete",
      usage: Object.fromEntries(
        comparisonMethods.map((method) => [method, totals.get(method)!.summary()]),
      ),
    };
  }
  return { modelFor, record, finish };
}

type ReplaySource = Pick<ReplayDependencies, "db" | "providerName">;
type ReplaySummary = {
  rows: readonly { projectId: string }[];
  extractionModel: string;
  embeddingModel: string;
};

// Each replay creates its own projects. Include the final millisecond in the
// half-open reporting window even when offline adapters finish synchronously.
async function addReplayUsage(
  add: (row: Usage) => void,
  { db, providerName }: ReplaySource,
  run: ReplaySummary,
  from: string,
  prices: UsagePricing,
) {
  const to = new Date(Date.now() + 1).toISOString();
  let matched = 0;
  for (const project of new Set(run.rows.map((row) => row.projectId))) {
    // Missing reports invalidate Mnemic totals without replaying the completed run.
    const report = await readUsageReport(
      db,
      project,
      { group_by: "model", group_limit: 2, from, to },
      prices,
    ).catch(() => null);
    if (!report || report.groups_truncated) return null;
    for (const { key } of report.groups) {
      if (key.provider_name !== providerName) return null;
      if (key.slot === "embedding" && key.model_id === run.embeddingModel) continue;
      if (key.slot === "extraction" && key.model_id === run.extractionModel) continue;
      return null;
    }
    const { calls, total_tokens, estimated_cost } = report.totals;
    if (!calls) continue;
    matched += calls;
    add({
      totalTokens: total_tokens.missing_calls ? null : total_tokens.reported,
      estimatedCost:
        !estimated_cost.unpriced_calls && estimated_cost.known_amount && report.currency
          ? { currency: report.currency, amount: estimated_cost.known_amount }
          : null,
    });
  }
  return matched;
}
