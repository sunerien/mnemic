import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { createFeatureFlagSnapshot, type FeatureFlagSnapshot } from "@mnemic/shared/flags";
import { readFeatureFlags } from "./repository.js";
export interface FeatureFlagOptions {
  /** Trusted effective operation snapshot; never accept it from an HTTP/model payload. */
  flagsSnapshot?: FeatureFlagSnapshot;
}
export const UNSUPPORTED_FEATURE_FLAGS = Object.freeze([
  "decay",
  "reranker",
  "read_time_resolution",
] as const);
/** Freeze once at operation entry. A supplied effective snapshot is final, including reinforcement. */
export async function captureFeatureFlags(
  db: PostgresJsDatabase,
  options: FeatureFlagOptions & { reinforce?: boolean } = {},
  capabilities: {
    decay?: boolean;
    reranker?: boolean;
    readTimeResolution?: boolean;
    operation?: "memory_write";
  } = {},
): Promise<FeatureFlagSnapshot> {
  // Writes retain retrieval flags in the trace without running their scoring policies.
  const writing = capabilities.operation === "memory_write";
  const supplied =
    options.flagsSnapshot !== undefined
      ? createFeatureFlagSnapshot(options.flagsSnapshot)
      : undefined;
  const supported: Record<(typeof UNSUPPORTED_FEATURE_FLAGS)[number], boolean> = {
    decay: writing || (supplied !== undefined && capabilities.decay === true),
    reranker: writing || capabilities.reranker === true,
    read_time_resolution: writing || capabilities.readTimeResolution === true,
  };
  const override =
    options.reinforce ??
    (process.env.MNEMIC_READ_REINFORCE !== undefined
      ? process.env.MNEMIC_READ_REINFORCE === "1"
      : undefined);
  const stored = supplied ?? (await readFeatureFlags(db));
  const snapshot =
    !supplied && override !== undefined
      ? createFeatureFlagSnapshot({
          ...stored,
          flags: { ...stored.flags, read_time_reinforcement: override },
        })
      : stored;
  if (UNSUPPORTED_FEATURE_FLAGS.some((key) => snapshot.flags[key] && !supported[key]))
    throw Error("unsupported feature flag enabled");
  return snapshot;
}
