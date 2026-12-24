# Salience in fused retrieval

Issue #10 uses the [decay curve](salience-decay.md) and the
[confirmation clock](salience-confirmation.md) to rank a bounded set of
candidates. Decay defaults to off. For chat and manual recall, install the
[managed policy](startup-retrieval-binding.md#salience-decay) and enable
`decay` through the authenticated flags API. Both endpoints use the server
clock at retrieval time and share one effective flag snapshot per request
with any enabled replay. Clients cannot supply the clock or policy. Only
the internal trace includes the decay breakdown.

## Reproduce the ranking time series

Run `eval:salience-series` against an isolated local PostgreSQL test database
with pgvector and migrations through 0020 already applied. It reads one JSON
object from stdin (up to 8 MiB). From the repository root, substitute your
local test connection for this example.

```sh
export MNEMIC_SALIENCE_TEST_URL='postgres://postgres@127.0.0.1:5432/mnemic_test'
printf '%s\n' '{"halfLifeDays":{"decision":28,"preference":14,"progress":7},"weight":0.5,"confirmDay":7,"sampleDays":[0,7,14]}' |
  pnpm --filter @mnemic/server --silent run eval:salience-series --csv
```

Omit `--csv` for JSON. The command requires an explicit user, a loopback host
(`127.0.0.1`, `[::1]` or `localhost`) and a database named `mnemic_test`,
`test` or `mnemic_isolated_` followed by 32 lowercase hexadecimal digits.
URL queries and fragments are rejected. It does not load `.env`, fall back
to `DATABASE_URL`, run migrations or call a model.

Use positive integer half-lives in days with decision > preference > progress,
and a weight in (0, 1]. Supply 3–64 strictly increasing integer sample days
from 0 through 36500. Start at 0 and include the confirmation day strictly
between the first and last samples.

Each run creates a temporary project inside one transaction. Four memories
match the keyword `Redis` equally. Their initial salience values are 0.60
(fact), 0.70 (decision), 0.75 (preference) and 0.80 (progress). At every
sample the command runs retrieval with decay off and on, with reinforcement
disabled in both arms. The control scores tie at 1, so their rank reflects
the version ID tie-break. The experiment reads the projection from the
retrieval trace and the actual order from the returned candidates.

On the confirmation day, a distinct message corroborates the progress item
through ingestion and the Resolver. The same instant is sampled twice, once
on each side of that write. The synthetic creation time is offset from the
transaction clock in 24-hour days. This projects a controlled sequence from
current rows without rewriting Observation timestamps.

| Progress sample           | Age (days) | Evidence | Confidence | Projected salience | Score | Rank |
| ------------------------- | ---------: | -------: | ---------: | -----------------: | ----: | ---: |
| Day 0                     |          0 |        1 |        0.6 |                0.8 |   0.9 |    1 |
| Day 7 before confirmation |          7 |        1 |        0.6 |                0.4 |   0.7 |    4 |
| Day 7 after confirmation  |          0 |        2 |        0.7 |                0.8 |   0.9 |    1 |
| Day 14                    |          7 |        2 |        0.7 |                0.4 |   0.7 |    3 |

The stored progress salience stays at 0.8. Only the new evidence raises
confidence. The final rank differs from day 7 because the other items also
aged. This fixture checks ranking mechanics and cannot establish retrieval
quality or calibrate production half-lives.

Reports contain four rows per sample, plus four for the extra confirmation
read. Rows follow the type order above. A fact has an empty half-life cell in
CSV. The transaction rolls back before output, including on failures. Invalid
input, database errors and inconsistent trace parameters produce exit code 1
and `SALIENCE_SERIES_FAILED` on stderr with no partial report. To stop running
the experiment, omit the command. No deployment change is required.

## Verify the managed lifecycle

Run the managed HTTP tests alongside the time-series experiment. The tests
use an isolated PostgreSQL database and offline model fixtures. From the
repository root with the [test database](../README.md) available, run

```sh
DEEPSEEK_API_KEY= DASHSCOPE_API_KEY= pnpm --filter @mnemic/server exec vitest run \
  test/managed-salience.integration.test.ts test/runtime-time-filter.integration.test.ts \
  test/salience-confirmation.integration.test.ts test/write-flags.integration.test.ts
```

The lifecycle test compares progress with one stable fact. Both match the
same keyword. The fact scores 0.8 throughout. With the seven-day progress
half-life and weight 0.5, expect the following results.

| Event                                            | Evidence count | Confidence | Projected salience | Score | Rank |
| ------------------------------------------------ | -------------: | ---------: | -----------------: | ----: | ---: |
| Initial read                                     |              1 |        0.6 |                0.8 |   0.9 |    1 |
| One week later, after recall and a chat question |              1 |        0.6 |                0.4 |   0.7 |    2 |
| A chat update replaces the value                 |              2 |        0.6 |                0.4 |   0.7 |    2 |
| Another message confirms the replacement         |              3 |        0.7 |                0.8 |   0.9 |    1 |

The durable worker processes each new message. The replacement candidate
has confidence 0.6 and importance 1. The stored salience stays at 0.8 and
the age continues from creation until a distinct Observation
confirms the new value. The test checks that Observation's recording time
against the confirmation timestamp in PostgreSQL.

Finally the fixture sets `valid_to` on the active version to the database
clock. With `retrieval_time` still off, a query unique to the expired
version abstains with an empty trace candidate list. The shared keyword
returns just the fact. See [default expiration](runtime-time-filter.md).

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
in the experiment and remove `salienceDecay`. This direct call needs no
change to the singleton in PostgreSQL. For managed use, [disable the flag
before removing the policy](startup-retrieval-binding.md#rollback).
[Memory writes](write-feature-flag-scope.md) retain the flag in their
snapshots and can process new evidence. Extraction and indexing may incur
their usual model costs.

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
