# Salience in fused retrieval

Issue #10 uses the [decay curve](salience-decay.md) and the
[confirmation clock](salience-confirmation.md) to rank a bounded set of
candidates. This experiment runs in the server's internal `retrieve` function.
The default path, startup configuration and HTTP API stay unchanged.

## Run a comparison

Use an isolated database with migration 0020 applied. Supply a trusted
snapshot and explicit [fusion settings](runtime-rank-fusion.md). For example,
this keyword-only comparison requires no embedding model.

```ts
import { DEFAULT_FEATURE_FLAGS, createFeatureFlagSnapshot } from "@mnemic/shared/flags";

const flagsSnapshot = createFeatureFlagSnapshot({
  schema_version: 1,
  revision: 0,
  flags: { ...DEFAULT_FEATURE_FLAGS, retrieval_vector: false, decay: true },
});
await retrieve(db, masterKey, projectId, "Redis", {
  flagsSnapshot,
  fusion: {
    mode: "weighted",
    weights: { keyword: 1, vector: 0, entity: 0, time: 0 },
    threshold: 0.1,
  },
  salienceDecay: {
    asOf: "2026-01-08T00:00:00Z",
    halfLifeDays: { decision: 28, preference: 14, progress: 7 },
    weight: 0.5,
  },
});
```

The numbers are illustrative. Use a fresh snapshot with `decay: false` for
the control. With the flag off, retrieval uses the original SQL ranking
and stored salience for budget selection. To roll back, turn off the flag
in the experiment and remove `salienceDecay`. Do not change the singleton
in PostgreSQL. The management API rejects persisted activation and memory
writes still reject an enabled decay flag.

## Clocks and type

- `asOf` is an explicit UTC observation clock with up to six fractional digits.
  PostgreSQL measures elapsed 24-hour days from `last_confirmed_at`, falling
  back to `created_at`, and clamps negative ages to zero. Choose an instant
  at or after the most recent confirmation for forward simulations.
  This projects the current state and cannot reconstruct an earlier database.
- `validAt` and [expiration](runtime-time-filter.md) independently determine
  candidate eligibility. Changing `asOf` cannot bring an expired version back.
- A belief keeps the type from its first recorded root version. Among versions
  with no predecessor, use the earliest by `recorded_from` then UUID that is
  current or closed in recorded time. This excludes late-evidence side
  branches and prevents a correction labelled `fact` from refreshing progress.
  The root Observation must belong to the same project and normalized group.
  Its Evidence conversation must also belong to the project. A missing or
  mismatched source fails the experiment before a retrieval trace is written.
- A single SQL statement reads the score components, content, timestamps and
  provenance. Resolving roots adds a join over version history. The candidate
  cap bounds the rows scored in memory, while SQL work depends on history size.

## Ranking and diagnostics

Apply the adjustment after per-route and fusion pool limits. A candidate
outside that pool cannot move into it. Let `b` be the original weighted or
RRF score, `s` the projected salience and `w` the explicit weight in (0, 1].
The adjusted score is `b − |b| × w × (1 − s)`. Unknown salience stays null
in the trace and receives zero strength credit. Negative cosine scores
therefore cannot improve as salience declines. Ties preserve SQL order.

For two keyword matches with base score 1 and weight 0.5, a progress item
starting at 0.8 ranks at 0.9, ahead of a stable fact at 0.8 with salience 0.6.
After one half-life the progress score falls to 0.7. A new corroborating
Observation restarts its interval and brings the score back to 0.9.

The adjusted `fusedScore` drives the abstention threshold and initial order
before optional reranking and top-K selection. The token budget uses projected
salience. A reranker or budget can change the final order. Candidate trace
metadata under `salienceDecay` records the original score, weight, projection
time, age in days, applicable half-life and projected salience. Raw route
contributions remain in `rankFusion`. Empty pools have no per-candidate
metadata. Retain the experiment configuration alongside results.

Retrieval leaves belief scores and timestamps untouched. Active decay rejects
read-time reinforcement. Calibration, a production rollout and the evaluation
matrix remain separate work.
