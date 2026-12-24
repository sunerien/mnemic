import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { captureFeatureFlags, type FeatureFlagOptions } from "../flags/runtime.js";
import { captureReplayRetrievalBinding, type ReplayRetrievalBinding } from "./replay-binding.js";
import { parseRuntimeMemoryBudget, type RuntimeMemoryBudget } from "./runtime-budget.js";

export type ManagedRetrievalBinding = ReplayRetrievalBinding &
  Readonly<{ memoryBudget?: Readonly<RuntimeMemoryBudget> }>;

/** Capture the trusted tokenizer and limit at app assembly, before any requests can run. */
export function captureManagedRetrievalBinding(
  value: unknown,
): ManagedRetrievalBinding | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value))
    return captureReplayRetrievalBinding(value);

  const { memoryBudget, ...retrieval } = value as Record<string, unknown>;
  const binding = captureReplayRetrievalBinding(retrieval);
  if (!binding) return undefined;

  const budget = parseRuntimeMemoryBudget(memoryBudget, true);
  return budget ? Object.freeze({ ...binding, memoryBudget: Object.freeze(budget) }) : binding;
}

/** Share one effective snapshot across replay and decay. The recording clock belongs to this read. */
export async function captureManagedScoring(
  db: PostgresJsDatabase,
  binding: Pick<ManagedRetrievalBinding, "readTimeResolution" | "salienceDecay">,
  options: FeatureFlagOptions & { reinforce?: boolean },
) {
  const { salienceDecay, readTimeResolution } = binding;
  const policy = salienceDecay ? { ...salienceDecay, asOf: new Date().toISOString() } : undefined;
  const flagsSnapshot = await captureFeatureFlags(db, options, {
    decay: !!policy,
    readTimeResolution: readTimeResolution === true,
    reranker: true,
  });
  return { flagsSnapshot, ...(policy ? { salienceDecay: policy } : {}) };
}
