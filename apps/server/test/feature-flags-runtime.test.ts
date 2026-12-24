import { expect, it } from "vitest";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { DEFAULT_FEATURE_FLAGS, createFeatureFlagSnapshot } from "@mnemic/shared/flags";
import { captureFeatureFlags } from "../src/flags/runtime.js";
const db = new Proxy({} as PostgresJsDatabase, {
  get() {
    throw Error("DB must not be read");
  },
});
it("a trusted snapshot is cloned/frozen synchronously and wins over later override options", async () => {
  const input = { schema_version: 1 as const, revision: 3, flags: { ...DEFAULT_FEATURE_FLAGS } };
  const result = captureFeatureFlags(db, { flagsSnapshot: input, reinforce: true });
  input.flags.memory_gate = false;
  const snapshot = await result;
  expect(snapshot.flags.memory_gate).toBe(true);
  expect(snapshot.flags.read_time_reinforcement).toBe(false);
  expect(Object.isFrozen(snapshot.flags)).toBe(true);
});
it.each(["decay", "reranker", "read_time_resolution"] as const)(
  "unsupported %s cannot silently pretend to run",
  async (key) => {
    const flagsSnapshot = createFeatureFlagSnapshot({
      schema_version: 1,
      revision: 0,
      flags: { ...DEFAULT_FEATURE_FLAGS, [key]: true },
    });
    await expect(captureFeatureFlags(db, { flagsSnapshot })).rejects.toThrow(
      "unsupported feature flag enabled",
    );
  },
);
it("invalid externally forged snapshot is rejected before database/model access", async () => {
  await expect(
    captureFeatureFlags(db, {
      flagsSnapshot: {
        schema_version: 1,
        revision: 0,
        flags: { ...DEFAULT_FEATURE_FLAGS, api_key: "PRIVATE" },
      } as never,
    }),
  ).rejects.toThrow();
});
it.each([null, false, 0])(
  "explicit malformed snapshot %s cannot fall back to a database read",
  async (value) => {
    await expect(captureFeatureFlags(db, { flagsSnapshot: value as never })).rejects.toMatchObject({
      name: "ZodError",
    });
  },
);
it("time filtering is a supported capability whose trusted snapshot still needs no database read", async () => {
  const input = createFeatureFlagSnapshot({
    schema_version: 1,
    revision: 0,
    flags: { ...DEFAULT_FEATURE_FLAGS, retrieval_time: true },
  });
  expect(await captureFeatureFlags(db, { flagsSnapshot: input })).toEqual(input);
});

it("entity retrieval is a supported capability with an immutable effective snapshot", async () => {
  const input = createFeatureFlagSnapshot({
    schema_version: 1,
    revision: 0,
    flags: { ...DEFAULT_FEATURE_FLAGS, retrieval_entity: true },
  });
  expect(await captureFeatureFlags(db, { flagsSnapshot: input })).toEqual(input);
});

it("only an explicit trusted reranker capability admits its operation snapshot", async () => {
  const input = createFeatureFlagSnapshot({
    schema_version: 1,
    revision: 4,
    flags: { ...DEFAULT_FEATURE_FLAGS, reranker: true },
  });
  const result = await captureFeatureFlags(db, { flagsSnapshot: input }, { reranker: true });
  expect(result).toEqual(input);
  expect(Object.isFrozen(result.flags)).toBe(true);
  await expect(
    captureFeatureFlags(db, { flagsSnapshot: input }, { reranker: false }),
  ).rejects.toThrow("unsupported feature flag enabled");
});
it.each(["decay", "read_time_resolution"] as const)(
  "a reranker capability cannot admit unsupported %s",
  async (key) => {
    const input = createFeatureFlagSnapshot({
      schema_version: 1,
      revision: 0,
      flags: { ...DEFAULT_FEATURE_FLAGS, reranker: true, [key]: true },
    });
    await expect(
      captureFeatureFlags(db, { flagsSnapshot: input }, { reranker: true }),
    ).rejects.toThrow("unsupported feature flag enabled");
  },
);

it.each(
  [false, true].flatMap((memory_gate) =>
    [false, true].map((authority_resolution) => ({ memory_gate, authority_resolution })),
  ),
)(
  "write scope preserves full immutable snapshot %j while ignoring retrieval-only reranker",
  async (flags) => {
    const input = createFeatureFlagSnapshot({
      schema_version: 1,
      revision: 12,
      flags: { ...DEFAULT_FEATURE_FLAGS, ...flags, reranker: true },
    });
    const result = await captureFeatureFlags(
      db,
      { flagsSnapshot: input },
      {
        operation: "memory_write",
      },
    );
    expect(result).toEqual(input);
    expect(Object.isFrozen(result.flags)).toBe(true);
    expect(result.flags.reranker).toBe(true);
  },
);
it("writes record decay without acquiring a retrieval capability", async () => {
  const input = createFeatureFlagSnapshot({
    schema_version: 1,
    revision: 13,
    flags: { ...DEFAULT_FEATURE_FLAGS, decay: true, reranker: true, read_time_resolution: true },
  });
  const snapshot = await captureFeatureFlags(
    db,
    { flagsSnapshot: input },
    { operation: "memory_write" },
  );
  expect(snapshot).toEqual(input);
  expect(Object.isFrozen(snapshot.flags)).toBe(true);
  await expect(
    captureFeatureFlags(
      db,
      { flagsSnapshot: snapshot },
      { reranker: true, readTimeResolution: true },
    ),
  ).rejects.toThrow("unsupported feature flag enabled");
});

it("write scope still validates the supplied decay flag before accessing the database", async () => {
  const invalid = { schema_version: 1 as const, revision: 0, flags: { ...DEFAULT_FEATURE_FLAGS } };
  Object.assign(invalid.flags, { decay: "true" });
  await expect(
    captureFeatureFlags(db, { flagsSnapshot: invalid }, { operation: "memory_write" }),
  ).rejects.toMatchObject({ name: "ZodError" });
});

it("write scope records read-time resolution without requiring or executing a read capability", async () => {
  const input = createFeatureFlagSnapshot({
    schema_version: 1,
    revision: 9,
    flags: { ...DEFAULT_FEATURE_FLAGS, read_time_resolution: true },
  });
  await expect(
    captureFeatureFlags(db, { flagsSnapshot: input }, { operation: "memory_write" }),
  ).resolves.toEqual(input);
  await expect(captureFeatureFlags(db, { flagsSnapshot: input })).rejects.toThrow(
    "unsupported feature flag enabled",
  );
});
