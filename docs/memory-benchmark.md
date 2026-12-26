# Synthetic project memory benchmark

Export the first version of the Issue #12 question set:

```bash
pnpm --filter @mnemic/server --silent run eval:dataset > mnemic-synthetic-v1.json
```

The export contains 20 independent synthetic project histories and 100
questions. Each history includes an approved technical choice, a competing
proposal, a retroactive correction, and an explicit withdrawal and deletion
request. The same question patterns are applied to 20 authored topics.
Questions within a project share evidence and should be treated as related
observations.

| Question pattern                   | Cases | Ground truth                                                                                                |
| ---------------------------------- | ----: | ----------------------------------------------------------------------------------------------------------- |
| Before the correction is recorded  |    20 | Use the original choice given the evidence visible at the cutoff. The conflicting proposal has no approval. |
| After the correction is recorded   |    20 | At the same effective date, use the newly recorded correction. The original choice is stale.                |
| Historical lookup after correction |    20 | At the earlier effective date, the original choice is valid.                                                |
| After deletion                     |    20 | Abstain. Both previously approved choices are stale for the current question.                               |
| Unrecorded detail                  |    20 | Abstain. The visible record never answers the question.                                                     |

## Using the export

- Select a project and replay its `sessions` in order through the question's
  `untilSessionId`, inclusive. Each session has a `recordedAt` timestamp and
  original `messages` with stable evidence IDs. Replay each question against
  its prescribed prefix so later sessions and earlier evaluation answers
  cannot influence it.
- Give the responding system the question's `text`. When the baseline
  supports an explicit effective-time parameter, use `queryValidAt`.
  A null value indicates a current or non-temporal question. The session
  cutoff defines the record available to the system even when the question
  text and effective date are identical across two probes.
- Keep `facts` and `gold` with the evaluator. Each fact identifies an
  approved choice, its effective start and supporting evidence. The gold
  answer references the expected fact ID. An abstention label either
  references the deletion message or has no evidence IDs when the requested
  detail is absent. Use the gold labels to grade observed responses and
  map delivered memory to the stable fact IDs for
  [targeted metrics](metrics.md).

The export is deterministic and requires no model, credentials or database.
Keep the dataset ID and source commit with a run. This dataset provides a
repeatable synthetic reference for baseline development. Real project traces,
live baseline execution, and cost measurements are separate evaluation work.

## Plan a ten-switch ablation

Use `eval:ablation-plan` to generate the twelve runs for either
[the benchmark matrix](#build-a-module-contribution-matrix) or
[the Survival profiles](#compare-survival-across-retrieval-profiles).
Planning reads a JSON object from stdin. It requires no database, credentials
or network access. The following example selects one Survival probe.

```sh
pnpm --filter @mnemic/server --silent run eval:ablation-plan > plan.json <<'JSON'
{
  "suite": "survival",
  "options": {
    "questionIds": ["database-at-50-current-choice"],
    "inputTokenBudget": 4096,
    "generationModel": "answer-v1",
    "extractionModel": "extract-v1",
    "embeddingModel": "embed-v1",
    "seed": 12,
    "topK": 3,
    "maxModelCalls": 150
  }
}
JSON
jq -c '.options as $common | .runs[] | $common + .settings' plan.json
```

For `"suite": "benchmark"`, supply [six-method options](#plan-the-six-method-call-budget-offline)
including the Mem0 model labels, candidate limit and window size. Use question
IDs from that dataset. Omit `questionIds` for the full suite. For batched
Survival, generate one plan per batch and keep the same control settings.

The shared `options` must include a positive `maxModelCalls` for **each** run.
The example's `maxModelCallsTotal` is the exact decimal string `"1800"`,
the sum of twelve independent limits. A run cannot borrow unused calls
from another run. Check per-run requirements with the corresponding
preflight command before spending any budget. The sum says nothing about
how many calls will be needed or whether the limit will suffice.

Each profile starts with a control (`flag: null`). Each remaining run flips
one flag against that control. Both controls use the shared feature defaults.
An optional top-level `control` object can override any of the four retrieval
flags, `memory_gate` and `authority_resolution` for both. For example,
`"control": {"retrieval_entity": true}` measures disabling entity retrieval.
The planner owns `resolutionExperiment` and `mnemicFlagOverrides`. It puts
reinforcement and the six common switches on the default path. The RRF
control uses write-time resolution. Its variants separately enable decay,
reranking and read-time resolution.

Pass `{ ...plan.options, ...run.settings }` to the corresponding measured
runner for each run, preserving order and using fresh evaluation projects.
Keep stored `read_time_resolution` off in the isolated evaluation database
for the default path. Supply the trusted Score provider ID through the runner
dependencies for the reranker arm. Planning never fetches provider settings
or changes flags. Grade the resulting submissions before comparing them.
A complete plan alone establishes no quality or cost result.

Invalid inputs, extra arguments and requests over 8 MiB produce
`INVALID_MEMORY_ABLATION_PLAN` on stderr and exit 1 without a partial plan.

## Memory Survival Test

```bash
pnpm --filter @mnemic/server --silent run eval:survival-dataset > mnemic-survival-v1.json
```

This separate synthetic dataset uses the same 20 project topics and 500
ordered sessions per project. Each project approves an initial choice in
session 7, records an unapproved proposal in session 13, and replaces the
initial choice in session 20. Half the projects approve a further change
in session 25. Subsequent sessions cover unrelated engineering tasks.
Original message texts carry the session ordinal so the source evidence
supports questions about a specific session.

After sessions 50, 100, and 500, each project supplies three questions
about the session-7 choice, whether the current choice differs from the
session-20 choice, and the current choice. The same probes and expected
answers at each checkpoint isolate the effect of the longer session
history. There are 60 questions per checkpoint and 180 in all.

Replay each project's original messages through the question's
`untilSessionId`, inclusive. Keep `gold.answer` and `gold.evidenceIds` on the
evaluation side. The change label is a boolean. Its source IDs include
session 20 and the later approval when there is one. For an unchanged
choice, session 20 supplies the last approval and the visible prefix
contains no further change. Choice answers name the approved technology.

The export is deterministic and runs offline.

### Run the ordinary vector baseline

Call `runSurvivalVectorBaseline(options, model)` from
`apps/server/scripts/context-baselines.ts` with the same `topK`,
`inputTokenBudget`, and model adapter described under [Vector memory
baseline](#vector-memory-baseline). Supply an optional `questionIds` list
for a smoke run, or omit it to execute all 180 questions. Each query ranks
only sessions in its project through its assigned checkpoint. The runner
reuses session embeddings as the visible prefix grows and keeps gold labels
with the evaluator.

Grade answered rows by question ID and map `context-overflow` rows directly
to the scoring input. Adapter failures stop the run. Keep the embedding model,
generation model, seed, and budget with the results.

### Run Mnemic at the survival checkpoints

Call `runSurvivalMnemic(options, dependencies)` from
`apps/server/scripts/survival-mnemic.ts`. Pass the same `inputTokenBudget`
and optional `questionIds` as for the vector run. Dependencies are a migrated
evaluation database (`db`), its `masterKey`, a configured `providerName`,
a `factory` for the extraction and embedding slots, and the paired run's
generation and token-counting adapter (`answerModel`).

Use a dedicated database with no server workers. The runner captures the
database's feature flags before replay and uses one effective snapshot for
every write and recall in the run.
The runner creates fresh projects, admits the original user messages in
session order, and waits for writeback before querying each cutoff. It uses
normal admission timestamps and synchronous writeback, so the experiment
measures survival across session count. Each probe uses hybrid retrieval and
the normal memory prompt with read-time reinforcement off by default. Probe text
is recorded in the retrieval trace. Probes and answers never become conversation
messages or extraction inputs.

The report includes project, cutoff, trace and selected belief version IDs,
alongside the answer or `context-overflow`. Each entry in `sourceEvidenceIds`
names the dataset message behind the corresponding `beliefVersionIds` entry.
The runner follows the selected version's source observation and matches its
message ID against messages already replayed for this project. A missing or
out-of-scope source stops the run before answer generation. Multiple versions
can originate from the same message. Retrieval abstention describes
anchor selection. In a [read-time experiment](#survival-resolution), replay
can remove every selected anchor. Grade the actual answer separately by question ID. An
extraction failure that exhausts its attempts stops the run. Evidence and
traces remain available in the evaluation database for attribution.

### Plan a paired run offline

```sh
pnpm --filter @mnemic/server --silent run eval:survival-plan < survival-plan.json
```

Pass `{ "options": ... }` with the same options as `runSurvivalPair`.
The plan lists the selected probes and the inclusive stop session for each
project. It counts each visible message once for first-attempt extraction
and each visible session once for cached vector-memory embedding. Each
selected probe contributes one query and up to one answer per method.
Mnemic query embedding applies when the vector route is enabled.

Optionally supply `"unitCostMicroUsd": { "extraction": 200, "embedding": 10,
"answer": 300 }` with caller-estimated average costs per call in millionths of
one US dollar. The numbers above are illustrative. The estimate assumes
every answer fits. It includes Mnemic query embeddings unless the run sets
`mnemicFlagOverrides.retrieval_vector` to false. Candidate-dependent
Mnemic indexing, retries and any remote work in the tokenizer are excluded.
For [reranking](#survival-reranking), the planner exposes
`calls.mnemic.maxRerankCalls` (one per selected probe). If you request
a cost estimate, include `reranker` in `unitCostMicroUsd`. The estimate
assumes every probe reaches Score. Empty and below-threshold pools skip it.
Use provider usage records to measure actual cost. The planner itself runs
without a database, credentials, or model calls.

### Run both methods together

Use `runSurvivalPair(options, dependencies)` from
`apps/server/scripts/survival-pair.ts` to run Mnemic and ordinary vector
memory with one question selection and input token budget. Provide the
same evaluation database dependencies as for Mnemic, with `model`
in place of `answerModel`. This adapter supplies `answer`,
`countInputTokens`, and `embed` for ordinary vector memory. Use
stateless generation with the same settings for both methods.

Set `topK` for the vector baseline and record `generationModel`,
`embeddingModel`, `extractionModel`, and `seed` in the options. These are
run metadata. Configure the adapters and Mnemic provider to use those
versions and seed before running the pair. Supply `questionIds` for a smoke
run, or omit it to run all 180 probes.

For an ablation, pass `mnemicFlagOverrides` to the paired or standalone Mnemic
runner. It accepts boolean overrides for `retrieval_vector`, `retrieval_keyword`,
`retrieval_entity`, `retrieval_time`, `memory_gate`, `authority_resolution`
and `read_time_reinforcement`. For example,
`{ "mnemicFlagOverrides": { "memory_gate": false } }` disables Gate scoring for
that run. Redaction still applies. Overrides leave the stored flags unchanged.
Only an explicit `read_time_reinforcement: true` enables [reinforcement](#survival-reinforcement).
Use the separate `resolutionExperiment` option for a [resolution comparison](#survival-resolution).
Use the RRF profile for [decay](#survival-decay) and
[reranking](#survival-reranking). The runner rejects enabled flags that require
unsupported capabilities before replay starts.

To measure time filtering, run the same probes twice with
`mnemicFlagOverrides.retrieval_time` set to `false` and `true`. Omitting
the override inherits the stored flag. Use fresh projects, traces and versions
for each arm, including comparisons between two individual reviews.

Session 50, 100 or 500 determines which messages are visible. Survival
probes have no explicit effective date. With filtering enabled, retrieval
uses the server's UTC query time and records it in
`retrieval_traces.query_valid_at`. The filter excludes current versions
that take effect in the future. With filtering disabled, this field is null
and the usual expiry check still applies. Neither arm searches prior versions
by date. The session 7 question still runs at the selected checkpoint.
Check the recorded times when comparing runs near a validity boundary.

`mnemicFlagsSnapshot` records the effective flags and the source database
revision in the artifact, grading draft and score report. Keep the flags
alongside the model versions and seed when comparing runs. Older artifacts
can still be scored without this field.

Set a positive integer `maxModelCalls` to cap a single paired run.
Reranking requires this cap. Each Score request spends one call.
The counter reserves one call before each Mnemic SDK invocation, including
write indexing and SDK retries. It also reserves a call before each injected
`answer` or `embed` invocation. Use a local tokenizer and account for any
retries or extra requests made inside your injected adapter separately.
The ceiling applies to calls, independent of token usage and billing.

Admission denial stops the run with `SURVIVAL_MODEL_CALL_BUDGET_EXHAUSTED`.
Existing database writes can remain, so use the dedicated evaluation
database. A completed capped run records `modelCallBudget.limit` and
`modelCallBudget.used` in the paired artifact and score report.

The artifact pairs `mnemic` and `vectorMemory` results by question ID in
dataset order. A context overflow is recorded for that method and question.
A runner exception stops the pair and leaves any records already written
in the evaluation database for diagnosis. Save the entire paired artifact
as JSON and keep its provenance for reviewing individual answers.

### Run Survival with a saved provider

Use `runProviderSurvivalPair` from `apps/server/scripts/provider-benchmark.ts`
to compare Mnemic and ordinary vector memory with the same stored provider.
**Calling it can incur charges.** [Plan the run offline](#plan-a-paired-run-offline)
first. Use a dedicated migrated database without workers and keep the provider
configuration fixed throughout the run.

```ts
const pair = await runProviderSurvivalPair(
  {
    questionIds: ["database-at-50-session-7-choice"],
    generationModel,
    extractionModel,
    embeddingModel,
    seed: 73,
    topK: 3,
    inputTokenBudget: 4096,
    maxModelCalls: 150,
  },
  { db, masterKey, providerName, countInputTokens, pricingJson },
);
```

Set the three model IDs to the chat, extraction and embedding slots of one
OpenAI-compatible provider. Supply a local token counter for the full answer
prompt. Both methods use the [same provider settings](#run-with-a-saved-provider)
as the six-method runner. Survival takes no Mem0 or sliding-window options.

The example asks about session 7 after 50 sessions. For the same probe at
100 and 500, add `database-at-100-session-7-choice` and
`database-at-500-session-7-choice` and revise the cap. Omitting `questionIds`
selects all 180 probes. The shared cap includes retries and indexing, so the
example limit cannot guarantee completion. On exhaustion the call fails with
`SURVIVAL_MODEL_CALL_BUDGET_EXHAUSTED`. Committed rows and earlier charges
can remain.

The runner checks the probe selection and experiment options before reading
the provider key. An enabled vector route requires a valid query embedding.
Disabling it for Mnemic leaves ordinary vector memory enabled. The returned
pair includes the [usage breakdown](#measure-survival-tokens-and-estimated-cost).
Save the whole pair and [prepare a grading draft](#prepare-a-manual-grading-draft)
before comparing the checkpoint results.

### Measure Survival tokens and estimated cost

Use `runMeasuredSurvivalPair` from `apps/server/scripts/survival-pair.ts`
with the same paired options and a required positive `maxModelCalls`.
The call cap covers both methods. Invalid prices and missing limits fail
before the runner creates projects or calls a model.

```ts
const pair = await runMeasuredSurvivalPair(options, {
  db,
  masterKey,
  providerName,
  factory,
  model: measuredModel,
  pricingJson,
});
```

For a custom adapter, implement `MeasuredVectorModel` from `apps/server/scripts/benchmark-usage.ts`.
Keep `countInputTokens` local. Both `embed` and `answer` return
`{ value, usage }` using the [same receipt format](#measure-usage-during-the-run)
as the six-method benchmark. Include adapter-internal retries in the receipt.
Use the exact extraction and embedding model IDs in the run options.

Save the whole pair for review. Its `metering.usage` has two entries.

- `mnemic` combines adapter answers with SDK usage from each fresh replay
  project, including extraction retries, index embeddings, query embeddings
  and any Score requests.
- `vector-memory` counts adapter embeddings and answers. Both methods
  retain work performed before a context overflow skips generation.

The optional `metering.mnemicUsageBreakdown` separates `answers` from
`memory` using the [six-method receipt format](#measure-usage-during-the-run).
Each stage records calls, tokens and estimated cost. The offline reader
checks the answer count and reconciles the two stages with Mnemic's totals.
For the call budget it counts one vector query per probe, one embedding
per visible session through the last selected checkpoint of each project,
and one generation per answered prompt on each side. The remaining calls
must match the SDK count when coverage is complete.

The optional server price table determines `metering.pricingRevision`.
An absent table leaves that field null. If SDK reports are unavailable,
labels mismatch or call counts fail to reconcile, `metering.sdkCoverage`
is `incomplete` and both Mnemic totals are null. The runner keeps the
answers and vector totals without repeating the run. Even with complete
SDK coverage, a missing token count or price leaves that total unknown.
Mixed currencies also produce a null cost. Keep the decimal strings intact.
These are estimates based on the supplied prices and adapter receipts.

The review and single-pair score preserve `metering`. Single-run ablations
report `controlMetering` and `variantMetering` when available. Batch scores
and batched ablations keep measurements on each batch, since pricing and
coverage can vary. Older unmeasured artifacts omit these fields. The
offline commands check structure and consistency but cannot verify receipts
or prices. Metering does not change grading or the accuracy thresholds.

#### Read totals across projects

When at least one batch has metering, `eval:survival-batch` adds
`usageTotals` alongside `totalModelCalls`. Batched ablations and the
[Survival matrix](#compare-survival-module-contributions) report totals
separately for the control and each variant. To inspect a matrix, run

```sh
jq '[.control, .variants[]] | map({run: (.flag // "control"),
  batches: (.batches | length), totalModelCalls, usageTotals})' matrix.json
```

Each batch counts once, including work on ungraded or excluded questions.
Compare `measuredBatches` and `sdkCompleteBatches` with the batch count.
If any batch lacks metering, both methods have null totals. A run with
no metering omits `usageTotals` altogether.

- `mnemic` and `vector-memory` each report `totalTokens` and `estimatedCost`
  as in the original receipts. A missing value invalidates only that sum.
  An incomplete SDK report leaves both Mnemic totals unknown.
- Each cost requires one currency across all batches for that method.
  Mnemic also requires a single known SDK pricing revision. The vector
  baseline uses independent adapter prices.
- Sums preserve integer tokens and twelve decimal places for amounts.
  The offline sum treats inputs with more than 128 integer digits as
  unknown for that field. The original receipts stay in `batches`.

When every batch includes a breakdown, `usageTotals.mnemicUsageBreakdown`
sums each stage once. If any SDK report is incomplete, `memory` is null
but `answers` stays available. A batch that skipped all answers adds no
answer calls. If every batch skipped them, answer tokens and cost are
unknown. Both stages use the same price checks as Mnemic's combined cost.

#### Compare Survival usage

`eval:survival-ablation` reports `usageDelta` at the top level for either
single runs or batches. In `eval:survival-matrix`, each measured variant
compares with the same control. Inspect the differences with

```sh
jq '{flag, usageDelta, usageDeltaByStage}' comparison.json
jq '.variants[] | {flag, usageDelta, usageDeltaByStage}' matrix.json
```

Both commands subtract the control's Mnemic totals from the variant's.
For example, disabling vector retrieval and saving 300 tokens gives
`totalTokens: "-300"`. This sign is independent of the switch direction.
Usage covers the whole run once, including work on excluded questions.
It excludes the vector baseline and is never split among checkpoints.

If either side has no measured batches, the report omits `usageDelta`.
Partial batch coverage or incomplete SDK coverage leaves both differences
null. Otherwise each difference requires two known totals. Estimated cost
also requires one currency and the same known SDK pricing revision across
both runs. Keep adapter prices fixed separately.

When both arms supply breakdowns for all batches, `usageDeltaByStage`
compares `answers` and `memory` separately, also as variant minus control.
An incomplete SDK report leaves only the memory stage unavailable in
this comparison. Survival stores aggregate call counts and differences
as decimal strings to preserve precision across batches. Individual
receipts retain numeric counts. Legacy files without breakdowns still
support the original whole-run comparison.

### Prepare a manual grading draft

Save the paired output to `survival-pair.json` and generate a draft:

```sh
pnpm --filter @mnemic/server --silent run eval:survival-review < survival-pair.json > survival-review.json
```

The draft adds the question, canonical reference answer and evidence IDs
beside the two method results. Use it only for evaluation after generation.
Each answered method has a grade entry with `outcome: null`. Edit it to
`correct`, `incorrect`, or `abstain` after reading the answer. The scorer
accepts a partially filled draft and counts remaining null grades as missing.
An overflow has no grade entry. The scorer uses the supplied outcomes and
canonical question IDs, so edits to draft reference text have no scoring effect.

### Score survival checkpoints

Score a paired artifact with the manual grades for its answers:

```sh
pnpm --filter @mnemic/server --silent run eval:survival-pair < survival-review.json
```

Use the filled draft or a JSON object with `pair` (the `runSurvivalPair`
artifact) and `grades` (an array of `{ questionId, method, outcome }` objects). Set
`method` to `mnemic` or `vector-memory`, and grade actual answers as
`correct`, `incorrect`, or `abstain`. A retrieval abstention alone does
not grade the generated answer. The scorer obtains context overflows from
the paired artifact and treats ungraded answers as missing. It rejects
duplicate grades, grades for overflows or absent questions, and mismatched
question IDs, cutoffs, or budget status. The report includes the run's
model labels, seed, budget and vector `topK`, without answer text.

Use `questionReviews` to investigate gaps. It lists executed probes where
either answer needs review, in dataset order, with their expected evidence
IDs and each method's outcome and input tokens. Both-correct probes are
omitted. An answered probe without a grade is `ungraded` here and missing in
the accuracy summary.

Both methods report `selectedGoldEvidenceIds` and `missingGoldEvidenceIds`.
Mnemic compares direct version sources with the reference evidence by default.
In the read arm, it compares the evidence selected by replay instead. Vector
memory compares all messages in the selected sessions. For example, a
question about a change since session 20 may need both sessions 20 and 25.
A current version sourced from session 25 alone leaves session 20 missing.
This comparison describes selection only. A version can summarize earlier
decisions, and a context overflow prevents generation even with full evidence
coverage. Only the supplied grades affect answer accuracy.

The offline scorer checks project and cutoff for both methods. It requires
one source per distinct Mnemic version and checks session order and `topK`
for vector memory. Empty selections have no matches. Older artifacts without
source IDs show `null` for unavailable coverage. To verify the actual
version-to-message links or diagnose a miss, follow the trace and version
IDs in the evaluation database and inspect the original answer.

#### Verify Survival vector prompts

Set `MNEMIC_EVAL_TOKENIZER_JSON` to the same local binding used during
generation. Add `--verify-context` to either scoring command before
reporting the vector comparison.

```sh
pnpm --filter @mnemic/server --silent run eval:survival-pair --verify-context < survival-review.json
jq -sc '.' database-review.json package-manager-review.json |
  pnpm --filter @mnemic/server --silent run eval:survival-batch --verify-context > combined.json
```

The check requires at least one probe, recorded tokenizer digests and
framing, and exactly `min(topK, checkpoint)` vector session IDs per
probe. For example, with `topK=51` the session 50 probe must list all
50 visible sessions. The scorer rebuilds the system instruction, selected
messages and question from the frozen dataset. It checks the recorded
input count even for prompts that overflowed. Editing the reference text
in the review cannot change the reconstructed prompt.

A mismatch in any project rejects the entire report with
`INVALID_MEMORY_SURVIVAL_PAIR` or `INVALID_MEMORY_SURVIVAL_BATCH` and
no partial output. Unknown or repeated switches also fail. Omit the
switch to score older submissions without a tokenizer or complete vector
sources. Verification preserves the scoring rules and output fields.
It does not validate the embedding ranking, reconstruct Mnemic's generated
memory block, check billed tokens or grade answers.

#### Explain a Survival checkpoint

Use `checkpoints[].diagnostics` in the paired report to find the probes
behind a lead or a shortfall. For example, inspect the 100-session
checkpoint and the questions Mnemic missed despite selecting all the
reference evidence.

```sh
pnpm --filter @mnemic/server --silent run eval:survival-pair < survival-review.json |
  jq '.checkpoints[] | select(.checkpoint == 100) | {
    status, shortfallPercentagePoints, leadPercentagePoints,
    paired: .diagnostics.jointlyGradedQuestions,
    wins: .diagnostics.mnemicOnlyCorrectIds,
    losses: .diagnostics.vectorOnlyCorrectIds,
    missedWithAllSources: .diagnostics.missesByGoldCoverage.mnemic.complete
  }'
```

Each executed probe counts once in `selectedQuestions`. Among jointly
graded probes, `bothCorrect` counts agreements on correct answers.
`bothMissedIds` lists shared misses. The two one-sided lists show where
the methods differ. For a fully graded checkpoint, subtract the number of
losses from wins and multiply by 100/60 to recover the lead in percentage
points. A tie fails the strict comparison even if Mnemic meets the
accuracy threshold.

`excludedIds` lists executed probes where either answer overflowed or
lacks a grade. Unselected probes appear only in the main score's missing
counts and unscored lists. Acceptance still requires all 60 probes per
checkpoint.

`missesByGoldCoverage` groups each method's incorrect answers and
abstentions independently, even if the other method has no grade.
Look up the IDs in `questionReviews` for the underlying selections.

| Group      | Distinct reference evidence selected     |
| ---------- | ---------------------------------------- |
| `complete` | All reference messages                   |
| `partial`  | Some but not all reference messages      |
| `none`     | No matches, including an empty selection |
| `unknown`  | Source IDs unavailable in the artifact   |

These groups help direct manual review. A complete match alone cannot
establish why the answer was wrong.

#### Track answers across checkpoints

An unchanged score can hide a newly missed answer and a newly correct
one. The `transitions` array in `eval:survival`, `eval:survival-pair` and
`eval:survival-batch` matches each repeated question by project and probe
kind. It compares sessions 50 to 100, 50 to 500 and 100 to 500. Each
comparison uses only its endpoints. A probe that was correct at 50,
incorrect at 100 and correct at 500 counts as retained for 50 to 500.

Each interval has 60 `expectedProbes`. Both methods use the same
`jointlyGradedProbes`, which requires grades for both methods at both
endpoints. An abstention counts as a miss. A missing grade, error or
context overflow excludes the probe from that interval. Check the
checkpoint `unscored` lists for the affected IDs. These diagnostics leave
the full-checkpoint acceptance criteria unchanged.

For each method, `retainedCorrect` and `bothMissed` count probes answered
correctly twice or missed twice. Each entry in `gains` or `losses` links the earlier
and later question IDs. The paired and batch reports also include
`fromCoverage` and `toCoverage` using the gold coverage categories above,
even when both methods answered correctly at one endpoint. During
read-time resolution the evidence comes from replay.

- `retentionPercent` is 100 × retained correct / (retained correct + losses).
  It is null when the method had no correct answers at the earlier endpoint
  among the matched probes.
- `deltaPercentagePoints` is 100 × (gains − losses) / jointly graded probes.
  It is null when no probes qualify. For example, retaining 42 of 48
  correct answers with no gains over 60 probes gives 87.5% retention and
  a change of −10 percentage points.

To inspect losses where Mnemic selected all reference evidence early
and none later, run this on a graded pair.

```sh
pnpm --filter @mnemic/server --silent run eval:survival-pair < survival-review.json |
  jq '.transitions[] | select(.fromCheckpoint == 50 and .toCheckpoint == 500) |
    {jointlyGradedProbes, losses: [.mnemic.losses[] |
      select(.fromCoverage == "complete" and .toCoverage == "none")]}'
```

#### Score standalone outcomes

For runs graded separately, supply outcome arrays directly using the
exported question IDs:

```sh
pnpm --filter @mnemic/server --silent run eval:survival < survival-outcomes.json
```

The input object contains `schemaVersion: 1`, `datasetId: "mnemic-survival-v1"`,
`generationModel`, an integer `seed`, and `runs`. Provide one run for each
`method` (`mnemic` and `vector-memory`) under the same model and seed. A run
contains an `outcomes` array of objects with `questionId` and `outcome`.
Grade each answer as `correct`, `incorrect`, or `abstain`. Record a context
budget overflow as `context-overflow` and an execution failure as `error`.
Omit questions that have yet to run. The scorer rejects unknown or duplicate
question IDs.

Accuracy uses all 60 questions at each checkpoint. An abstention counts as
a graded miss. Missing, overflow, and error outcomes leave accuracy unknown
for that method at that checkpoint. To pass, Mnemic must reach 80%, 70%,
and 60% at sessions 50, 100, and 500, respectively, and strictly beat
ordinary vector memory at each checkpoint. A known threshold miss is a failure
even with an incomplete baseline. An undecidable result is
`insufficient-data`.

The report includes threshold shortfall and baseline lead in percentage
points, outcome counts by probe kind, and question IDs for unscored outcomes.
Use those breakdowns to investigate deviations. The scorer consumes supplied
grades offline. Generating and grading live answers is a separate step.

### Score Survival runs in project batches

To avoid replaying all 10,000 sessions after an interruption, run one
project or a group of projects at a time. Use the same model versions,
seed, `inputTokenBudget`, vector `topK` and effective flags throughout.
Keep the adapter configuration fixed as well. The offline scorer can
compare recorded settings but cannot verify which models ran.

For example, export the question IDs for two separate runs.

```sh
pnpm --filter @mnemic/server --silent run eval:survival-dataset > survival.json
for project in database package-manager; do
  jq --arg id "$project" '[.projects[] | select(.id == $id) | .questions[].id]' \
    survival.json > "$project-questions.json"
done
```

Use each array as `questionIds` in a separate `runSurvivalPair` call.
Save and [grade each completed run](#prepare-a-manual-grading-draft)
separately. If one run fails, rerun that batch from the beginning with
fresh replay projects. A failed attempt can still incur charges. The
runner does not automatically save progress or resume a partial project.

```sh
jq -sc '.' database-review.json package-manager-review.json |
  pnpm --filter @mnemic/server --silent run eval:survival-batch > combined.json
```

The command accepts an array of 1–20 nonempty review submissions, up to
8 MiB in total. Each grade must belong to its own submission. Keep all
selected probes for a project in one batch, even at different checkpoints.
Each synthetic project must correspond to one distinct replay project.
The scorer requires recorded project IDs, unique trace IDs and flag
snapshots, and rejects version IDs shared across projects. Use
`eval:survival-pair` for older artifacts missing the required metadata.

The report recomputes scores from individual outcomes in dataset order.
Missing probes and null grades remain missing. The two-project example
therefore cannot establish a pass for all 60 probes at any checkpoint.
The report retains the common `mnemicFlags` and lists the project IDs,
question IDs, flag revision and call budget for each run in `batches`.
`totalModelCalls` is the exact decimal sum of the submitted runs' used
calls, or null if any run lacks a counter. Each cap applies separately.
The sum excludes failed attempts outside the submitted runs.

Invalid or incompatible submissions exit 1 with
`INVALID_MEMORY_SURVIVAL_BATCH` and no partial report. The command reads
stdin without contacting the database or any model. Keep review files
private because they contain answers.

### Compare a Survival ablation

Run a control and a variant on the same probe selection. Change one switch
in `mnemicFlagOverrides` or compare the two resolution modes below.
Grade the Mnemic answers in both drafts.
Use the same model versions, seed, token budget, vector `topK`, and optional
model call limit. Keep adapter settings and the evaluation environment fixed.

Pass the two graded drafts in a JSON object with `control` and `variant` keys:

```sh
jq -n --slurpfile control control-review.json --slurpfile variant variant-review.json \
  '{control: $control[0], variant: $variant[0]}' |
  pnpm --filter @mnemic/server --silent run eval:survival-ablation > survival-ablation.json
```

The offline command checks the recorded settings, effective flags and probe
IDs in both drafts. The output reports control and variant accuracy and
their difference in percentage points (variant minus control) at each
checkpoint. Both percentages use the questions graded in both runs. An
abstention counts as a miss. The report lists questions that gained or lost
a correct answer and identifies ungraded or overflow questions excluded
from the comparison. A checkpoint without jointly graded questions has
null percentages. Use the full checkpoint scorer for the Survival
acceptance thresholds.

#### Inspect evidence behind a Survival change

At each checkpoint, `probeChanges` lists the jointly graded questions
where Mnemic's answer grade or reference evidence coverage changed.
For example, find correct answers that became misses when the variant
selected fewer of the required sources.

```sh
jq -r '.checkpoints[].probeChanges[] |
  select(.control.outcome == "correct" and .variant.outcome != "correct" and
         .control.goldCoverage == "complete" and
         (.variant.goldCoverage == "partial" or .variant.goldCoverage == "none")) |
  .questionId' survival-ablation.json
```

The same entries appear under `checkpoints[].variants[].probeChanges` in
`eval:survival-matrix` and `checkpoints[].groups[].variants[].probeChanges`
in `eval:survival-profiles`. Each variant uses its profile's control and
the report's common set of graded questions. An overflow or missing
Mnemic grade excludes that question across the comparison.

- `outcome` is the supplied grade. A switch from `incorrect` to `abstain`
  appears in the list even though both count as misses.
- `goldCoverage` uses the [checkpoint categories](#explain-a-survival-checkpoint).
  Two versions citing the same message cover one source. Missing source
  metadata gives `unknown`. An empty selection or an empty read-time replay
  gives `none`. With replay, only the evidence delivered by replay counts.

Changes within one coverage category stay out of the list when the grade
also stays the same. Use the question IDs to inspect the original reviews.
Coverage alone cannot establish the cause of an answer change.

#### Survival resolution

Use a dedicated evaluation database with no background workers. Each run
creates fresh projects. The read arm keeps the first version active even
after a withdrawal, so keep these projects out of client traffic.

```ts
const control = await runMeasuredSurvivalPair({ ...options, resolutionExperiment: "write" }, deps);
const variant = await runMeasuredSurvivalPair({ ...options, resolutionExperiment: "read" }, deps);
```

The planner, standalone Mnemic runner and unmetered pair runner accept the
same option. Both arms use the [benchmark resolution profile](#compare-write-time-and-read-time-resolution)
(`rrf-v1`, up to five Mnemic anchors). Vector memory keeps its own `topK`.
Write mode resolves updates during ingestion. Read mode indexes the first
version of each group and replays admitted observations through the probe's
cutoff. The result affects only that answer. Compare measured usage as well
as grades because replacement versions can require extra indexing calls.

Generate and grade a review for each arm, then use `eval:survival-ablation`
above. Keep `sourceEvidenceIds` for the retrieved anchors. In read mode each
row also needs `mnemic.replay`, an ordered list of `anchorVersionId`,
`observationId` and `sourceEvidenceId` records. An empty list gives zero
gold evidence coverage. For context overflows these fields describe the
planned selection and the answer stays ungraded.

Omit `resolutionExperiment` for the original ranking path. Use one profile
per comparison in `eval:survival-ablation` and `eval:survival-matrix`.
The original path supports reinforcement. The `rrf-v1` profile supports
resolution, decay and reranking. Both RRF arms reject reinforcement. To report these effects
together, use the [two-profile report](#compare-survival-across-retrieval-profiles).

#### Survival reranking

Use a dedicated evaluation database and a trusted Qwen Score provider.
Scoring sends probe and candidate text to the provider and may incur
charges. Supply the stored provider ID through the paired runner's
dependencies. Pass the same finite call limit to both arms.

```ts
const run = (reranker: boolean) =>
  runMeasuredSurvivalPair(
    {
      ...options,
      maxModelCalls,
      resolutionExperiment: "write",
      mnemicFlagOverrides: { ...options.mnemicFlagOverrides, reranker },
    },
    { ...deps, rerankerProviderId },
  );
const control = await run(false);
const variant = await run(true);
```

You can also use `runSurvivalPair` or hold `resolutionExperiment` at
`"read"` for both arms. Only an explicit true override enables scoring.
Use false for the control even when the database flag is on. The enabled
arm pins the credential and revision once before replay. If a Score request
fails, the run stops before generating an answer from the fallback order.

The review preserves `rerankerProfile` (provider ID, revision and model).
Scores report `rerankCalls` for non-abstaining retrievals, including those
whose prompts overflowed. Zero means no probe exercised the model.
The measured runner reconciles this count against successful usage records.
The offline scorer checks that each batch's own budget covers the calls,
even without an itemized receipt. It cannot independently verify the provider.

Single-pair comparisons put these fields in `controlReranking` or
`variantReranking`. Batch and matrix reports keep them on the corresponding
arm. Use one provider revision across all batches and keep it fixed when
comparing other flags with reranking enabled.

#### Survival decay

Hold `resolutionExperiment` fixed at `"write"` or `"read"` for both arms. For
example, use these two sets of options on fresh projects with identical
questions, model versions, budgets and seed.

```ts
const base = { ...options, resolutionExperiment: "write" };
const run = (decay: boolean) =>
  runMeasuredSurvivalPair(
    { ...base, mnemicFlagOverrides: { ...options.mnemicFlagOverrides, decay } },
    deps,
  );
const control = await run(false);
const variant = await run(true);
```

The enabled arm records `decayProfile: "idle-30d-v1"`. At each project
checkpoint the runner samples the database clock after writeback and adds
30 periods of 24 hours. All probes at that checkpoint use that instant for
[salience scoring](runtime-salience.md). The effective-date filter still
uses the live query time. The experiment leaves stored timestamps and
salience unchanged. Actual elapsed time since creation or confirmation
includes time spent replaying later messages. Session counts do not
represent elapsed days.

This profile fixes the weight at 0.5 and half-lives at 28 days for decisions,
14 for preferences and 7 for progress. Facts retain their baseline salience.
These are illustrative parameters. The comparison measures the effect of
applying projected salience to RRF scores, including the baseline salience
weight. Inspect `candidates[].salienceDecay` in each retrieval trace for
the clock, age, base score and projection.

Set `decay` explicitly. A stored enabled flag alone cannot select an evaluation
policy and stops the run before project creation. An explicit `false` overrides
that stored value for the control. The original ranking path cannot enable
decay. Scoring rejects a missing, unknown or inconsistent profile.

#### Survival reinforcement

Run the same probes twice in fresh evaluation projects. Omit the override
for the control and set `mnemicFlagOverrides: { read_time_reinforcement: true }`
for the variant. Neither the stored flag nor `MNEMIC_READ_REINFORCE` enables
this experiment. The switch adds no model calls. It changes the salience of
selected beliefs in the evaluation database, including when the answer later
overflows. See [read-time reinforcement](#read-time-reinforcement) for the
update rule and the limits of interpreting selection counts.

Use the paired comparison above or include the variant in the matrix.

```sh
jq '.selectionExposure' survival-ablation.json
jq '.variants[] | select(.flag == "read_time_reinforcement") | .selectionExposure' matrix.json
```

Only a reinforcement comparison reports these counts. Each side counts
all executed probes across checkpoints, regardless of grades. Selecting
the same version at sessions 50 and 100 and a replacement at 500 gives
three selections and one repeat. Use review drafts with project and trace
IDs and aligned version and source arrays, including empty arrays for
abstentions. Both commands reject shared project, trace or version IDs
between runs, conflicting sources for one version and inconsistent
abstention markers. Omit `resolutionExperiment` in both reinforcement runs.

#### Compare project batches

For [independent project runs](#score-survival-runs-in-project-batches),
give each side an array of graded drafts. Use the original review files.
The summary from `eval:survival-batch` omits some individual grades needed
for the comparison.

```sh
jq -s '.' control/database-review.json control/package-manager-review.json > control.json
jq -s '.' variant/database-review.json variant/package-manager-review.json > variant.json
jq -n --slurpfile control control.json --slurpfile variant variant.json \
  '{control: $control[0], variant: $variant[0]}' |
  pnpm --filter @mnemic/server --silent run eval:survival-ablation > comparison.json
```

Use the same project grouping, questions and optional call cap for each
matching batch. Order within and between batches does not matter. Replay
both sides in fresh projects. The command rejects reuse of a database
project, retrieval trace or belief version across sides. Each side accepts
1–20 batches and the complete input must fit within 8 MiB. Mixing one
draft with an array or submitting incompatible batches exits 1 with
`INVALID_MEMORY_SURVIVAL_ABLATION` and no partial report.

Every jointly graded question has equal weight within its checkpoint,
regardless of batch size. The report keeps the same checkpoint fields
as the single-run comparison. For arrays, `control` and `variant` each
contain `mnemicFlags`, `batches` and `totalModelCalls` with the same
meaning as in the batch scorer. Check each batch for its flag revision
and call budget. Only the single-run format reports top-level flag
snapshots and a shared call limit.

### Compare Survival module contributions

Use one shared control to compare up to seven switches on the original path
or nine with RRF on the same questions.
Supply one graded review or an array of graded reviews per JSONL line.
Start with the control, then provide one variant per switch. For example,
with the gate enabled and entity retrieval disabled in the control, run

```sh
jq -c '.' control.json gate-off.json entity-on.json |
  pnpm --filter @mnemic/server --silent run eval:survival-matrix > matrix.json
jq -r '.checkpoints[] | .checkpoint as $at | .variants[] |
  [$at, .flag, .contributionPercentagePoints] | @tsv' matrix.json
```

Each variant must flip exactly one supported flag relative to the control.
Use each flag once. Match the run settings, questions, project grouping and
call limits across all runs. Use fresh database projects, retrieval traces
and belief versions for every run, including between variants. The report
lists missing and unsupported flags separately and preserves batch budgets
and available metering once per run.

At each checkpoint, a question counts only if every Mnemic run has a grade
and fits the context budget. Check `excluded` for missing grades and context
overflows by run. Abstentions count as misses. Vector-memory grades are
validated separately and do not affect this denominator. Percentages are
`null` when no questions qualify.

`gains`, `losses` and `deltaPercentagePoints` compare the variant to the
control. `contributionPercentagePoints` always measures accuracy with the
flag enabled minus accuracy with it disabled. For example, if turning off
the gate loses one correct answer in ten, the delta is −10 points and the
gate contributes +10 points. Effects depend on the other flag settings.
Do not add them together or infer a Survival threshold verdict.

This offline command reads only stdin. Each line may contain up to 8 MiB
of UTF-8 JSON. Invalid input, blank lines or extra arguments cause exit 1
with `INVALID_MEMORY_SURVIVAL_MATRIX` and no partial report.

### Compare Survival across retrieval profiles

Use `eval:survival-profiles` to measure reinforcement and resolution on the
same questions while keeping a separate control for each ranking algorithm.
It reads graded reviews offline. Each JSONL line holds one review or an
array of reviews from independent project batches.

For example, prepare four runs with the same questions, models, seed, input
budget, vector `topK`, batch layout and per-batch call limits.

| File              | Profile   | Change from the common settings                           |
| ----------------- | --------- | --------------------------------------------------------- |
| `baseline.json`   | `default` | Omit `resolutionExperiment`, reinforcement off            |
| `reinforced.json` | `default` | Set `mnemicFlagOverrides.read_time_reinforcement` to true |
| `write.json`      | `rrf-v1`  | Set `resolutionExperiment` to `"write"`                   |
| `read.json`       | `rrf-v1`  | Set `resolutionExperiment` to `"read"`                    |

```sh
jq -c '.' baseline.json reinforced.json write.json read.json |
  pnpm --filter @mnemic/server --silent run eval:survival-profiles > profiles.json
jq -r '.checkpoints[] | .checkpoint as $at | .jointlyGradedQuestions as $n |
  .groups[] | .profile as $profile | .variants[] |
  [$at, $n, $profile, .flag, (.contributionPercentagePoints // "unmeasured")] |
  @tsv' profiles.json
```

The first run for each profile is its control. Both controls must have
identical effective flags. Database revisions may differ. Use fresh projects,
trace IDs, versions and observations across runs. Each profile needs at least
one variant. Each variant flips one switch relative to its own control.
Measure a switch only once across the report. For all ten supported
switches, add the six default variants for vector, keyword, entity, time,
Gate and authority to the four runs above. Add two independent write
experiments on fresh projects, enabling only `decay` in one and only
`reranker` in the other relative to the write control. Use identical finite
limits for corresponding batches. Check `missingFlags` and `unsupportedFlags`
before interpreting the result.

Each checkpoint uses the intersection of graded Mnemic answers that fit
the context budget across **all** runs. A missing grade in the write control,
for example, excludes the question from both comparisons and appears as
`rrf-v1:control` in `excluded[].ungraded`. An empty intersection gives null
percentages. Within each group, contribution measures enabled accuracy minus
disabled accuracy. Top-level `groups` retain each run's original usage and
budgets, including calls for excluded questions. Each `usageDelta` uses that
profile's control.

The command accepts up to 8 MiB of UTF-8 JSON per line. Invalid input or extra
arguments cause exit 1 with `INVALID_MEMORY_SURVIVAL_PROFILES` and no partial report.

## Run a plan with a saved provider

**This command can incur charges.** Use a dedicated, migrated local database
with no workers. Prepare one [OpenAI-compatible provider](#run-with-a-saved-provider)
there and keep its configuration fixed. The CLI creates replay projects and
writes usage records. It does not provision the database or register providers.

Set these environment variables privately in the process running the command.
There is no fallback to `DATABASE_URL` or `MNEMIC_MASTER_KEY`.

- `MNEMIC_EVAL_DATABASE_URL` points to `mnemic_eval`. Use a `postgres://` or
  `postgresql://` URL with a username, a loopback host (`127.0.0.1`, `[::1]`
  or `localhost`) and no query or fragment. The integration fixtures also accept
  `test` and `mnemic_isolated_` followed by 32 lowercase hexadecimal digits.
- `MNEMIC_EVAL_MASTER_KEY` is the 64-digit hex key for that database.
  `MNEMIC_EVAL_PROVIDER` names the saved provider with all three model slots.
- `MNEMIC_EVAL_TOKENIZER_JSON` binds trusted local assets to the generation
  model. Replace the example paths and framing counts with the ones for your
  model.
- For a reranking experiment set `MNEMIC_EVAL_RERANKER_PROVIDER_ID` to the
  saved Score provider ID. Set [`MNEMIC_USAGE_PRICES_JSON`](usage-reports.md)
  to estimate costs. Without rates, costs stay unknown.

```json
{
  "modelId": "answer-v1",
  "tokenizerFile": "/absolute/path/tokenizer.json",
  "tokenizerConfigFile": "/absolute/path/tokenizer_config.json",
  "perMessageTokens": 3,
  "replyTokens": 2
}
```

The local budget counter tokenizes each role and content separately without
special tokens. It adds `perMessageTokens` per message and `replyTokens` once
per prompt. Both are nonnegative 32-bit signed integers. Validate this formula
against your chat template before comparing methods. For a template that
needs joint tokenization, supply a custom counter through the library instead.
Provider usage comes from the measured calls.

Start with a single question and match the model IDs to your provider. Keep
the plan and output files private. Omitting `questionIds` selects every
question in the chosen dataset.

```sh
umask 077
cat > benchmark-plan.json <<'JSON'
{
  "options": {
    "questionIds": ["database-before-correction"],
    "inputTokenBudget": 4096, "windowSessionCount": 1, "topK": 3, "candidateLimit": 5,
    "generationModel": "answer-v1", "embeddingModel": "embed-v1",
    "extractionModel": "write-v1", "mem0ExtractionModel": "write-v1",
    "mem0ClassificationModel": "write-v1", "seed": 42, "maxModelCalls": 40
  }
}
JSON
pnpm --filter @mnemic/server --silent run eval:benchmark-plan < benchmark-plan.json
```

Inspect the [offline estimate](#plan-the-six-method-call-budget-offline).
Feed the **same input file** to the runner. It requires `--allow-billable`
and a positive `maxModelCalls` that covers at least the mandatory calls.
The cap limits attempts, not money. Indexing, retries and additional facts
can exhaust it. On failure the command exits nonzero without a partial JSON
report. Prior charges and committed rows may remain. Check usage before retrying.

```sh
pnpm --filter @mnemic/server --silent run eval:provider benchmark --allow-billable < benchmark-plan.json > measured.json
jq '.run' measured.json | pnpm --filter @mnemic/server --silent run eval:benchmark-review > review.json
```

Grade the draft and [generate the report](#generate-one-benchmark-report).
For [Survival](#run-survival-with-a-saved-provider), use the
[paired planner input](#plan-a-paired-run-offline) with its own call cap.
The review command takes the entire pair. Optional `unitCostMicroUsd` affects
only the offline estimate.

```sh
pnpm --filter @mnemic/server --silent run eval:provider survival --allow-billable < survival-plan.json > survival-pair.json
pnpm --filter @mnemic/server --silent run eval:survival-review < survival-pair.json > survival-review.json
```

### Reproduce the input budget

Keep both tokenizer files with the experiment. To check whether two runs
counted prompt tokens the same way, inspect the recorded settings.

```sh
jq '.run.tokenCounter' measured.json
jq '.tokenCounter' survival-pair.json
```

The provider command records the counting rule (`role-content-v1`),
`perMessageTokens` and `replyTokens`, plus the SHA-256 digests of the exact
bytes loaded from each file (`tokenizerSha256` and `tokenizerConfigSha256`).
Moving a file preserves its identity. Even a whitespace change produces a
different digest. The record omits local paths and file contents. Keep the
same dependency lockfile and verify the framing against your model.

The benchmark JSON report carries this record in `settings.tokenCounter`.
Survival scores keep it at the top level. Reviewers should leave it unchanged.
Batch scoring and ablation comparisons require matching records across all
inputs, including controls in different retrieval profiles. Older runs and
custom counters without a record still work together, but their tokenizer
identity is unknown. Comparing one of them with a recorded run fails.

These checks compare reported settings. They cannot authenticate an edited
file or prove that the provider used the same tokenizer for billing.

## Run Mnemic and all five baselines together

Use `runMemoryBenchmarkSuite` from `apps/server/scripts/benchmark-mnemic.ts`
with a dedicated migrated evaluation database and no background workers.
Pass the [five-method adapter](#run-all-five-memory-baselines) as `model`.
All six methods use its stateless answer generator and tokenizer. Configure
the adapter and Mnemic provider slots to match the model labels and seed
before running. The runner records these settings and does not configure
the models.

```ts
const { mnemic, suite, modelCallBudget } = await runMemoryBenchmarkSuite(
  {
    questionIds: ["database-before-correction", "database-after-correction"],
    inputTokenBudget: 4096,
    windowSessionCount: 1,
    topK: 3,
    candidateLimit: 5,
    generationModel,
    embeddingModel,
    extractionModel,
    mem0ExtractionModel,
    mem0ClassificationModel,
    seed: 12,
    maxModelCalls: 60,
  },
  { db, masterKey, providerName, factory, model },
);
```

Omit `questionIds` for all 100 probes. Revisit the example limit first.
Mnemic runs first, followed by the five baselines in the same dataset
order for reporting. Each prompt gets the same input token budget. Keep
each method's overflow status even when other methods answered that question.

`maxModelCalls` applies once across the entire run. It is required for
reranking and optional otherwise. It covers Mnemic extraction, embedding
and Score requests plus calls to the adapter's
`answer`, `embed`, `extract` and `classify`. Token counting and retries
inside the injected adapter fall outside the counter. With a limit set,
`modelCallBudget` reports the limit and calls used. Live adapters may
incur charges. Exhaustion raises `BENCHMARK_MODEL_CALL_BUDGET_EXHAUSTED`
before the next call. A failed run returns no partial report. Earlier
database writes and charges can remain.

### Plan the six-method call budget offline

Before replay, pass the same suite options to `eval:benchmark-plan`. It
reads JSON from stdin and uses the frozen synthetic dataset. It needs
no database, model keys or adapters.

```sh
pnpm --filter @mnemic/server --silent run eval:benchmark-plan <<'JSON'
{
  "options": {
    "questionIds": ["database-before-correction", "database-after-correction"],
    "inputTokenBudget": 4096, "windowSessionCount": 1, "topK": 3, "candidateLimit": 5,
    "generationModel": "offline-chat", "embeddingModel": "offline-vector",
    "extractionModel": "offline-extraction", "mem0ExtractionModel": "offline-facts",
    "mem0ClassificationModel": "offline-classifier", "seed": 12, "maxModelCalls": 20
  }
}
JSON
```

These two questions share three sessions. Each project contributes its
history once through the latest selected cutoff, regardless of input or
question order. The `projects` array shows those prefixes. The `calls`
object separates work by method. Use `budget` to compare the limit with
three scenarios.

| Scenario                 | Calls in this example | Assumptions                                                                                                                                                                                  |
| ------------------------ | --------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `minimum`                | 11                    | One Mnemic extraction per message, one Mem0 extraction and one vector embedding per session, and one vector baseline query per question. All other calls are excluded from this lower bound. |
| `allFitNoFacts`          | 25                    | All six methods answer every question. Both extractors return no facts. Mnemic embeds each query unless explicitly disabled.                                                                 |
| `allFitOneAddPerSession` | 33                    | Same as above, except Mem0 extracts and adds one fact per session. Each fact costs one embedding and one classification. Every probe now has active memory and embeds its query.             |

Each `shortfall` is the number of calls above the limit, or null when
uncapped. A positive minimum shortfall rules out completing the suite.
Zero shortfall cannot guarantee completion. The examples exclude retries
and Mnemic index embeddings. More extracted facts can increase usage,
while overflowing prompts skip generation. The planner cannot read stored
flags, so set `mnemicFlagOverrides.retrieval_vector` explicitly to match
the run. Disabling it leaves baseline embeddings unchanged.

With reranking enabled, `calls.mnemic.maxRerankCalls` gives a separate
upper bound of one Score request per selected question. The three budget
scenarios assume no Mnemic hits and exclude these conditional calls.

The plan counts invocations only. Use the measured runner below for
tokens and cost. Planning never starts or changes a run. A valid plan
exits 0 even with a shortfall. Invalid input exits 1 with
`INVALID_MEMORY_BENCHMARK_PLAN` and no partial plan.

#### Split questions by full-context budget

A mixed run cannot support separate [scale checks](metrics.md#check-scale-thresholds)
because its writes and usage belong to the entire run. Before paying for
generation, set only the [local tokenizer binding](#run-a-plan-with-a-saved-provider)
(`MNEMIC_EVAL_TOKENIZER_JSON`) and run the planner with the same input:

```sh
pnpm --filter @mnemic/server --silent run eval:benchmark-plan --split-context < benchmark-plan.json > split.json
jq '.fullContext | {fit, overflow, splitMinimum}' split.json
```

The original plan still describes one run. The additional `fullContext`
section counts the system instruction, every visible message through the
question's cutoff, the question and framing. Check `prompts` for each
question ID and input count in dataset order. A prompt exactly at
`inputTokenBudget` fits. Compare `tokenCounter` with the measured run to
check the assets and framing.

Each nonempty group lists its `questionIds` and `minimumCalls` under the
same lower-bound assumptions as the table above. Empty groups are null.
When both groups contain questions from the same project, running them
separately repeats part of the history. For example, replaying three and
four sessions separately instead of four together adds nine minimum calls
when each session has one message. `splitMinimum` shows the sum, the extra
calls over a single run and the shortfall against **one** original limit.

Check `fullContext.comparisonRisks` before running the overflow group.
Only the full-context method can skip an answer because of the budget
and still produce a comparison. The planner lists the question ID, method
and input token range wherever it detects an overflow risk.

```sh
jq '.fullContext.comparisonRisks[] | select(.overflow == "certain")' split.json
```

- **certain** means even `minInputTokens` exceeds the budget. The no-memory
  prompt and sliding window have exact counts. Vector memory also has an
  exact count when `topK` covers all visible sessions.
- **ranking-dependent** means the shortest vector selection fits but the
  longest exceeds the budget. The planner sums the smallest and largest
  `topK` whole-session costs separately, adding the system instruction,
  question and reply framing once. It never generates embeddings.

For example, if the fixed prompt costs 33 tokens and four sessions cost
17, 23, 28 and 26, two sessions require 73–87 tokens in total. A budget of
72 always overflows. At 73 the outcome depends on ranking. At 87 the
planner omits this risk because every selection fits.

The planner keeps every selected question and leaves call estimates
unchanged. If a comparison is impossible, adjust the budget or retrieval
settings consistently for all runs and plan again. An empty risk list
cannot guarantee a complete report. Mnemic and Mem0-style prompts depend
on facts produced during the run.

To prepare a separate input for a nonempty group, select `fit` or
`overflow`. Remove the original call cap to avoid spending it twice.

```sh
jq -e --arg group fit '
  .fullContext[$group] as $cohort | select($cohort != null) |
  {options: (.options | .questionIds = $cohort.questionIds | del(.maxModelCalls))}
' split.json > fit-plan.json
```

Allocate a fresh `maxModelCalls` to each group before running either one.
Reranking requires a cap even at planning time. Check both plans against
the combined budget. Grade the runs separately, then
[verify both reports against the saved split](#verify-both-reports-against-the-saved-split).
A group may still lack the observations needed to score all six metrics.

Without the switch, the planner ignores tokenizer settings. Unknown or
repeated arguments, or an invalid binding in split mode, produce
`INVALID_MEMORY_BENCHMARK_PLAN` with no partial output.

### Run with a saved provider

Use `runProviderBenchmark` from `apps/server/scripts/provider-benchmark.ts`
to run the same six methods without implementing a model adapter. **Calling
this function can incur charges.** Use a dedicated migrated evaluation
database without workers. Keep the provider configuration fixed during the run.

```ts
const measured = await runProviderBenchmark(options, {
  db,
  masterKey,
  providerName,
  countInputTokens,
  pricingJson,
});
```

- Use the suite options above with a positive `maxModelCalls`. Set
  `questionIds` explicitly for a small first run. Supply a local
  `countInputTokens(messages)` for the complete answer prompt, including
  message framing. Keep the same tokenizer and budget across methods.
- Name one stored OpenAI-compatible provider with all three slots. Before
  creating replay projects, the runner matches `generationModel` to chat,
  `embeddingModel` to embedding and all three extraction and classification
  labels to extraction. It requests temperature zero and the recorded seed
  for language calls. Check that the endpoint honors these settings.
- Mem0-style extraction expects a JSON string array. Classification expects
  a single ADD, NOOP, UPDATE or DELETE object. UPDATE and DELETE must name
  a supplied candidate. Incomplete answers and malformed decisions fail the run.
  Use 1024-dimensional embeddings. When vector retrieval is enabled, the
  run fails on a missing or invalid query vector before grading a fallback.
  Disabling the vector route for Mnemic leaves baseline embeddings in place.
- The adapter makes one SDK call per admitted operation. Native replay
  retries also spend the shared budget. An optional reranker experiment
  still needs its own trusted `rerankerProviderId`. A failed run returns
  no partial report. Earlier requests may already be billable and committed
  evaluation rows remain in the database.
- Pass the optional [usage price table](usage-reports.md) as `pricingJson`.
  Adapter receipts use the matching rate at call start and preserve unknown
  totals and costs independently. Adapter calls write unscoped usage rows.
  Only the fresh projects' memory work contributes to the native SDK totals,
  so answers and baseline calls count once. Save the same measured artifacts
  described below for review and scoring.

### Measure usage during the run

Use `runMeasuredMemoryBenchmarkSuite` from `apps/server/scripts/benchmark-mnemic.ts`
to generate the optional `usage.json` for the comparison below. Pass the same options with
a positive `maxModelCalls` and use a dedicated evaluation database.

```ts
const measured = await runMeasuredMemoryBenchmarkSuite(options, {
  db,
  masterKey,
  providerName,
  factory,
  model: measuredModel,
  pricingJson,
});
const { run, usage } = measured;
```

Save `run` as `run.json` and `usage` as `usage.json`. Keep the complete
return value `measured` as `measured.json` for the [combined report](#generate-one-benchmark-report).
This preserves the usage breakdown, `pricingRevision` and `sdkCoverage` alongside the totals.

- For a custom adapter, implement `MeasuredModel` from `apps/server/scripts/benchmark-usage.ts`.
  Keep token counting local. Each `answer`, `embed`, `extract` and `classify`
  returns its usual result as `value` alongside `usage`. For example, an
  answer can return the following object.

  ```json
  {
    "value": "PostgreSQL",
    "usage": {
      "totalTokens": "120",
      "estimatedCost": { "currency": "USD", "amount": "0.000120000000" }
    }
  }
  ```

  Include any internal retries in the adapter totals. Use null for each
  unknown field or for the entire usage object. Record the adapter models
  and pricing basis separately. The runner cannot verify these reports.

- For Mnemic, the runner adds the external answer usage to the
  [server usage reports](usage-reports.md) for the fresh replay projects.
  These include extraction attempts, index embeddings, query embeddings
  and any Score calls. For reranking, the meter checks each project's
  successful `qwen-score-api` calls against its non-abstaining retrievals.
  Supply the optional server price table as a JSON string in `pricingJson`.
  Its fingerprint is `pricingRevision`. Omitting it leaves SDK costs unknown.
- `sdkCoverage` checks the provider and model labels and reconciles the
  total SDK row count plus adapter calls against the shared call counter.
  A missing report, mismatched label or count makes coverage `incomplete`
  and clears both Mnemic totals. The completed answers and baseline totals
  remain available. Keep other writers out of these projects because
  aggregate counts cannot detect a missing row offset by an extra one.

Totals use exact decimal strings per method. A missing token count or price
clears that field for the method. Mixed currencies clear the cost. A method
with no calls has two nulls, while reported zeroes survive. Complete SDK
coverage can still have missing tokens or prices. Treat costs as estimates.

To investigate a token overrun, inspect `mnemicUsageBreakdown` in the
measured file or combined report. Both stages include `calls`, `totalTokens`
and `estimatedCost` for the entire run.

- `answers` counts one adapter call per answered Mnemic question. An
  overflowing prompt skips the answer but can still incur memory costs.
- `memory` counts extraction (including retries), indexing, query embedding
  and reranking. Incomplete SDK coverage makes this stage null
  while preserving the answer receipt.

Older files and standalone reports have no breakdown. The runner also
omits it if a stage total exceeds 128 integer digits, keeping the original
method totals intact.

### Review and compare all six methods

Save the complete return value of `runMemoryBenchmarkSuite` as
`run.json`. Keep the original file unchanged. The following offline
commands need no database connection or model credentials.

```sh
pnpm --filter @mnemic/server --silent run eval:benchmark-review < run.json > review.json
```

Use the [annotation protocol](metrics.md#annotation-protocol) to edit
`review.json`. It contains answers and source text, so keep it private.

1. In `suite`, grade the [five baseline answers and Mem0 writes](#run-all-five-memory-baselines).
2. In each answered `mnemic.rows` entry, fill `annotation.observed`
   with `correct`, `incorrect` or `abstain` and `annotation.recalledFactIds`
   with the distinct fact states delivered to the model. Use `[]` if
   retrieval abstained. Grade the answer independently of retrieval.
   Leave overflow annotations null.
3. Replace `mnemic.writes` with an array of `{id, label}` records after
   inspecting committed semantic writes in the evaluation database.
   Use unique IDs and label each write `relevant`, `neutral` or `noise`.
   Use `[]` only after confirming zero writes. A null list means unreviewed.

Each Mnemic row carries the project and trace IDs for inspection.
`sourceMessages` follows the ranked version IDs by default. During
[read-time resolution](#compare-write-time-and-read-time-resolution)
it follows the replayed observations. Sources can repeat. Inspect the
corresponding version or observation to identify the delivered fact.
Keep all other fields and ordering intact.

### Generate one benchmark report

After grading, use `eval:benchmark-report` to produce the six-method
comparison table and the [scale assessment](metrics.md#check-scale-thresholds)
from the same submission. For a measured run, combine the complete
`measured.json` with the review of its `run` field.

```sh
jq -cs '.[0] + {review: .[1]}' measured.json review.json |
  pnpm --filter @mnemic/server --silent run eval:benchmark-report > report.json
```

For an ordinary run, use the same submission as the bundle command.
If you have separate usage totals, pass `usage.json` as the third input
and add `usage: .[2]` to the object.

```sh
jq -cs '{run: .[0], review: .[1]}' run.json review.json |
  pnpm --filter @mnemic/server --silent run eval:benchmark-report > report.json
```

- `settings` records the full question selection, model labels, seed,
  budgets and retrieval parameters, including the resolution profile
  when present. `flagsSnapshot` retains the effective Mnemic flags.
  `callsUsed` covers the entire suite and is null for an uncapped run.
- `comparison.rows` contains the six metrics, total tokens and estimated
  cost for each method. Question metrics use the fitting cohort. See
  `comparison.fullContextOverflow` for the other questions. Usage and
  write counts cover the whole run.
- `comparison.correctionPairs` compares [answers before and after a
  correction](metrics.md#compare-answers-before-and-after-a-correction).
  Check `comparison.fullContextOverflow.correctionPairs` for pairs where
  either question exceeded the full-context budget.
- `comparison.temporalPairs` compares [two effective dates at one
  cutoff](metrics.md#compare-two-effective-dates-at-one-cutoff). Check
  `comparison.fullContextOverflow.temporalPairs` when either probe overflowed.
- `comparison.postDeletion` separates [abstention and exposure to withdrawn
  facts](metrics.md#check-responses-after-deletion). Check
  `comparison.fullContextOverflow.postDeletion` for overflowing questions.
- `scale` includes the threshold decisions and diagnostic question IDs.
  Inspect `scale.status` even when the command exits successfully.
  Missing write populations can leave quality unassessed.
- `metering` is null for standalone submissions, even with supplied
  usage. A measured submission must include the call budget, all six
  usage entries, `sdkCoverage` and `pricingRevision` (null if unpriced).
  Incomplete SDK coverage requires both Mnemic totals to be null.
  With a breakdown, the report reconciles complete stage totals with
  Mnemic's usage and checks call counts against `modelCallBudget.used`.
  It subtracts one call per generated answer across all six methods,
  one vector query per question, and one session embedding and one
  Mem0 extraction per distinct session in each project's replay prefix.
  Each Mem0 decision costs two calls (embedding and classification),
  including `NOOP`. Only nonempty Mem0 snapshots incur a query embedding.
  An overflowing prompt skips its answer but retains the retrieval work.

  The remainder must cover at least one Mnemic extraction per replayed
  message and one Score call per non-abstaining retrieval when enabled.
  With complete SDK coverage it must equal the reported memory
  calls, including retries and embeddings. With incomplete coverage the
  memory stage stays null. Older submissions without a breakdown retain
  their original checks. These offline checks cannot verify provider
  calls or prices independently.

The command reads up to 8 MiB of UTF-8 JSON from stdin. It rechecks the
review against the run without contacting a model or database. Invalid
input exits 1 with `INVALID_MEMORY_BENCHMARK_REPORT` and no partial report.
The report omits answers and evidence text. Keep model labels free of
credentials and keep the original run and review private.

#### Verify baseline prompt counts

To recheck all five baselines before publishing a report, set
`MNEMIC_EVAL_TOKENIZER_JSON` to the local tokenizer binding used for
the run. Pass the same graded submission as above.

```sh
jq -cs '.[0] + {review: .[1]}' measured.json review.json |
  pnpm --filter @mnemic/server --silent run eval:benchmark-report --verify-context > verified.json
```

The check compares both asset digests and the framing settings, then
recounts each answer prompt, including overflows. It uses the system
instruction, the selected messages and the question. No-memory uses
an empty history. Sliding window, vector memory and full context use
complete messages from the validated sessions. Mem0-style uses one
message per selected fact at that cutoff, even if several facts came
from the same session.

A mismatch, missing counter metadata or unavailable assets produce
`INVALID_MEMORY_BENCHMARK_REPORT` with no partial output. Combine
`--verify-context` with `--csv` in either order. Successful verification
leaves the output format unchanged. Without the switch, single reports
still work without tokenizer assets or recorded counter metadata.

These counts describe the local input budget. The check does not
reconstruct Mnemic's generated memory block from ID references, rerun
ranking, prove what a provider received or validate billed tokens.

#### Export a CSV comparison

Pass `--csv` to export the [six method rows](metrics.md#export-the-comparison-as-csv)
from the same reviewed submission. Reuse the original inputs so the
command can recheck the grades and usage receipts.

```sh
jq -cs '.[0] + {review: .[1]}' measured.json review.json |
  pnpm --filter @mnemic/server --silent run eval:benchmark-report --csv > comparison.csv
```

The table keeps fitting and overflowing question scores separate and
reports each method's total costs once. Retain `report.json` for the
run settings, metering details and scale decisions.

#### Explain a token overrun

When all questions fit, the [scale check](metrics.md#check-scale-thresholds)
caps Mnemic's total at half the full-context tokens, rounded down. Inspect
`scale.tokens.stageDiagnostics` to see how much memory processing could
fit if answer usage stayed fixed.

| Field                   | Meaning                                                       |
| ----------------------- | ------------------------------------------------------------- |
| `answerExcessTokens`    | Tokens by which answers alone exceed the cap.                 |
| `memoryAllowanceTokens` | Budget left for memory after answers, with a minimum of zero. |
| `memoryExcessTokens`    | Memory tokens beyond that allowance.                          |
| `unusedTokens`          | Budget left after both stages.                                |

For example, 101 full-context tokens give a cap of 50. If answers use
42 and memory uses 9, memory has an allowance of 8 and exceeds it by 1.
If answers use 51 instead, they alone exceed the cap by 1 and all 9
memory tokens count toward the excess. The two excess fields always
sum to `scale.tokens.excessTokens`. This accounting order explains the
gap without predicting how a change to retrieval would affect answers.

The fields are exact integer strings. The report omits the diagnostics
when the breakdown or either stage's token count is missing, the
full-context total is zero or unknown, or any question overflows.
Missing prices do not affect this check. The standalone `eval:scale`
command receives only whole-run totals and keeps its existing output.

### Export separate comparison and scale reports

```sh
jq -cs '{run: .[0], review: .[1]}' run.json review.json |
  pnpm --filter @mnemic/server --silent run eval:benchmark-bundle > comparison-input.json

pnpm --filter @mnemic/server --silent run eval:compare < comparison-input.json
pnpm --filter @mnemic/server --silent run eval:scale < comparison-input.json
```

For [measured usage](metrics.md#compare-baseline-runs), add `usage: .[2]`
to the jq object and pass `usage.json` as the third file. Missing usage
stays null. Only full-context overflow supports a separate comparison.
For overflow elsewhere, rerun all methods on a common fitting set.

The commands validate the recorded settings, question cutoffs and source
references. Bundling checks the completed review against the original run
and emits the existing comparison format without answer or evidence text.
The offline checks cannot authenticate the original run, verify database
contents or establish that all writes were graded. Each command accepts
up to 8 MiB of UTF-8 JSON on stdin. Invalid input produces only
`INVALID_MEMORY_BENCHMARK_REVIEW` or `INVALID_MEMORY_BENCHMARK_BUNDLE`.

### Verify both reports against the saved split

Use this check when `eval:benchmark-plan --split-context` produced two
nonempty groups. Keep the original `split.json` and the same local
`MNEMIC_EVAL_TOKENIZER_JSON` binding. For a single group, use
[`eval:benchmark-report`](#generate-one-benchmark-report) directly.

Pass three compact JSON lines in order. Start with the plan, then the
fitting and overflowing **graded submissions**. Each submission is the
input to the single-run report command. For measured runs:

```sh
jq -cs '.[0] + {review: .[1]}' fit/measured.json fit/review.json > fit.json
jq -cs '.[0] + {review: .[1]}' overflow/measured.json overflow/review.json > overflow.json
jq -c . split.json fit.json overflow.json |
  pnpm --filter @mnemic/server --silent run eval:benchmark-split-report > split-report.json
jq '{modelCalls, fit: .fit.scale, overflow: .overflow.scale}' split-report.json
```

The command rebuilds the plan offline and automatically
[verifies all five baseline prompt counts](#verify-baseline-prompt-counts)
with the same counter for both groups. A full-context prompt exactly at
the budget belongs in the fitting group.
Each submission must cover exactly its planned questions, use the same
tokenizer fingerprint and framing, and match the planned models, seed,
budget, retrieval settings and flag overrides. Both runs must agree on
effective flags and reranker identity and revision. Flag revisions and
call allocations may differ. Each run needs fresh project and trace IDs.

`fit` and `overflow` retain the two single-run reports, including any
insufficient-data decisions. They use different comparison rules. There
is no pooled score or cost. `questionIds` follows dataset order.
`modelCalls.plannedLimit` is the original single-run cap or null.
`allocated` and `used` sum the independent caps and recorded calls as
decimal strings. Both stay null if either submission lacks call accounting.
A recorded count below the group's planned minimum fails validation.
A combined allocation above the original cap stays visible for review.
This offline check cannot enforce spending, authenticate artifacts or
recount Mnemic's generated memory prompts.

Each line is limited to 8 MiB of UTF-8 JSON. Invalid input, an incompatible
local tokenizer or extra arguments produce only
`INVALID_MEMORY_BENCHMARK_SPLIT_REPORT` on stderr, with no partial report.

### Compare a single benchmark switch

Use two independent [six-method runs](#run-mnemic-and-all-five-baselines-together).
Keep the question selection, model versions, seed, input budget, baseline
settings and optional call limit fixed. Change one effective switch in
`mnemicFlagOverrides` for the second run. The supported switches are
`memory_gate`, `authority_resolution`, `retrieval_vector`, `retrieval_keyword`,
`retrieval_entity`, `retrieval_time`, `read_time_reinforcement`,
[`decay` with RRF](#compare-salience-decay) and
[`reranker` with RRF](#compare-reranking). For example, compare vector retrieval
enabled in the control with `retrieval_vector: false` in the variant.

Grade each run separately. For [measured runs](#measure-usage-during-the-run),
keep the complete runner output so the comparison can check SDK coverage
and pricing. Each side uses the same submission as
[`eval:benchmark-report`](#generate-one-benchmark-report).

```sh
jq -cs '.[0] + {review: .[1]}' control/measured.json control/review.json > control.json
jq -cs '.[0] + {review: .[1]}' variant/measured.json variant/review.json > variant.json
jq -cs '{control: .[0], variant: .[1]}' control.json variant.json |
  pnpm --filter @mnemic/server --silent run eval:benchmark-ablation > ablation.json
```

Standalone `{run, review, usage?}` submissions still work on either side.
Keep both input files private. The command rejects shared project or
trace IDs, different settings and zero or multiple switch changes. The
combined input limit is 8 MiB of UTF-8 JSON. Invalid input exits 1 with
`INVALID_MEMORY_BENCHMARK_ABLATION`.

The report scores Mnemic over all selected questions, including those
that overflowed only in the full-context baseline. Each of the
[six metrics](metrics.md#definitions) retains both numerators, denominators
and ratios. The two differences are in percentage points.

- `deltaPercentagePoints` is variant minus control.
- `contributionPercentagePoints` is enabled minus disabled for higher-is-better
  metrics. For Noise Rate and Stale Recall Rate it is disabled minus enabled.
  A positive value always favors enabling the switch. If either denominator
  is zero, both differences are null.

Each side includes its effective flags, the whole suite's `callsUsed` when
a limit was set, and Mnemic's own `usage`. Measured sides also retain
`metering.sdkCoverage` and `metering.pricingRevision`.

When both sides provide measured submissions, `usageDelta` reports Mnemic's
variant usage minus control usage. A negative value means the variant used
fewer tokens or cost less. For example, 1,300 tokens versus 1,600 gives
`totalTokens: "-300"` regardless of which way the switch changed.
Amounts retain twelve decimal places. Missing values and inputs with more
than 128 integer digits leave the corresponding difference null. Cost
also requires the same currency and a shared, non-null pricing revision.
Standalone usage alone cannot establish this comparison. Keep provider,
adapter prices and runtime settings fixed separately. The offline command
cannot verify those settings or establish causality from a single pair.

#### Find gains and regressions behind a flat score

An unchanged accuracy can hide a gain on one question and a loss on
another. Inspect `questionOutcomes` in `eval:benchmark-ablation` or
`groups[].variants[].questionOutcomes` in `eval:benchmark-matrix`.
Each variant uses its own profile's control.

```sh
jq '.questionOutcomes | {enabledOnlyCorrectIds, disabledOnlyCorrectIds}' ablation.json
```

The two lists name the questions answered correctly on only one side of
the switch. Their orientation stays the same if you swap control and
variant. Their lengths plus the counts `bothCorrect` and `bothIncorrect`
cover every graded Mnemic question. A correct outcome requires a correct
answer when the evidence supports one and an abstention otherwise.
This diagnostic leaves the six metric definitions unchanged.

`changes` lists only questions whose grade or recall summary changed, in
dataset order. Each entry gives the question ID and the `control` and
`variant` results in input order. Inspect `observed` and `correct` alongside
`recalledFacts`, `staleFacts` and `goldRecalled`. The last field is null
when the question requires abstention. Recall uses the graded facts in
the delivered context and the gold for that question's time boundaries.
Reordering facts or exchanging two labels with the same counts and gold
coverage leaves the summary unchanged.

For example, this shows where the variant lost the expected fact and
stopped answering correctly. Check the original review before assigning
a cause.

```sh
jq -r '.questionOutcomes.changes[] |
  select(.control.goldRecalled and .variant.goldRecalled == false and
         .control.correct and .variant.correct == false) |
  .questionId' ablation.json
```

#### Locate changes in token usage and cost

Each arm retains its [`mnemicUsageBreakdown`](#measure-usage-during-the-run)
when supplied. If both arms include it, `usageDeltaByStage` shows the
change in calls, tokens and estimated cost for `answers` and `memory`.
Each difference is variant minus control, using the same pricing checks
as `usageDelta`. For example, skipping 100 query embeddings at three
tokens each saves 300 memory tokens even if answer usage stays flat.
The combined `usageDelta` still covers the whole run.

If either SDK report is incomplete, `usageDeltaByStage.memory` is null.
You can still compare the answers. Missing tokens and incompatible
prices affect only the corresponding fields in each stage. An older
file without a breakdown leaves `usageDeltaByStage` absent.

#### Compare answers across corrections

Inspect `correctionPairs` in `eval:benchmark-ablation` or
`groups[].variants[].correctionPairs` in `eval:benchmark-matrix`.
Each comparison uses the [complete correction pairs](metrics.md#compare-answers-before-and-after-a-correction)
graded for Mnemic in both runs. A full-context budget overflow in another
method does not exclude a pair. With no complete pairs, the rates and
differences are null and the change list is empty.

- A positive contribution to `bothCorrectRate` means enabling the switch
  increased the share of pairs answered correctly at both cutoffs.
- A positive contribution to `staleExposureRate` means enabling the switch
  reduced exposure to superseded facts in the second context. For example,
  a drop from 50% to 25% contributes +25 percentage points.

The `changes` list identifies each pair by its after-correction question ID.
It compares `correctBefore`, `correctAfter` and `exposed` in the control and
variant. Switching from an incorrect answer to abstention still counts as
a miss. A change from getting only the first answer right to getting only
the second right appears even when both rates stay the same.

To find cases where the variant lost the correct answer after a correction,
run

```sh
jq '.correctionPairs.changes[] |
  select(.control.correctAfter and (.variant.correctAfter | not)) |
  .questionId' ablation.json
```

#### Compare answers across effective dates

Inspect `temporalPairs` in `eval:benchmark-ablation` or
`groups[].variants[].temporalPairs` in `eval:benchmark-matrix`. Both arms
use every complete Mnemic pair, including pairs that exceeded the
full-context baseline's budget. Positive contributions mean enabling the
switch improved paired answer accuracy (`bothCorrectRate`) or paired
gold recall (`bothGoldRecalledRate`). With no pairs the differences are null.

Each entry in `changes` identifies a pair by its historical question ID.
The control and variant each report `historicalCorrect`, `recentCorrect`,
`historicalGoldRecalled` and `recentGoldRecalled`. Switching which date
was answered correctly can leave both aggregate rates unchanged.
To inspect historical misses where the variant still received the right fact, run

```sh
jq '.temporalPairs.changes[] |
  select(.variant.historicalGoldRecalled and (.variant.historicalCorrect | not)) |
  .questionId' ablation.json
```

#### Compare behavior after deletion

Inspect `postDeletion` in `eval:benchmark-ablation` or
`groups[].variants[].postDeletion` in `eval:benchmark-matrix`. Each variant
uses its own profile's control. Both arms use all selected Mnemic deletion
questions, including those where only full context overflowed.

- For [abstention accuracy and stale exposure](metrics.md#check-responses-after-deletion),
  `deltaPercentagePoints` measures variant minus control. A positive
  `contributionPercentagePoints` means enabling the flag increased correct
  abstention or reduced exposure to withdrawn facts. For example, if
  disabling Gate raises exposure from 50% to 100%, Gate contributes +50
  percentage points. With no deletion questions, rates and differences are null.
- `changes` lists only questions where the answer switched between answering
  and abstaining (`abstained`) or the context switched between containing
  withdrawn facts and containing none (`exposed`). Each entry includes both
  outcomes. Two questions can change in opposite directions and leave a
  rate unchanged. Replacing one withdrawn choice with another still counts
  as exposure.

To find questions where the variant introduced exposure despite abstaining,
run

```sh
jq '.postDeletion.changes[] |
  select(.variant.abstained and .variant.exposed and (.control.exposed | not)) |
  .questionId' ablation.json
```

These diagnostics use the graded facts in the delivered context. They do
not change the six primary metrics or the scale decision.

#### Compare write-time and read-time resolution

Pass a top-level `resolutionExperiment` option to the synthetic runner.
For a paired report, run the six methods twice with the same settings:

```ts
const control = await runMemoryBenchmarkSuite({ ...options, resolutionExperiment: "write" }, deps);
const variant = await runMemoryBenchmarkSuite({ ...options, resolutionExperiment: "read" }, deps);
```

Grade each run and use the `eval:benchmark-ablation` command above.
The measured runner accepts the same option. Both runs pin `rrf-v1`
(k = 60, threshold 0.001, 200 candidates per route and overall, top 5
anchors). Both reject read-time reinforcement. The option sets the
effective `read_time_resolution` flag in memory. Omitting the option
keeps the original retrieval path. The comparison rejects pairing that
path with an experimental run because the scoring rules differ.

- **Write** resolves conflicts as evidence arrives and indexes replacement
  versions. This is the control for the resolution comparison.
- **Read** runs extraction, Gate and deduplication, keeps every admitted
  Observation and indexes only the first version per normalized subject
  and attribute. At each question the existing replay policies resolve
  the selected groups using the history available at the session cutoff.
  The result is used only for this answer. The first version remains
  active in the evaluation database even after a retraction. Use a dedicated
  database with no background workers. Do not serve these projects to clients.

`beliefVersionIds`, `sourceEvidenceIds` and `retrievalAbstained` describe
the retrieved anchors in both runs. In the read arm, `replay` lists each
delivered observation ID, its anchor version ID and its dataset evidence
ID in prompt order. An empty list means no memory survived, even when
retrieval found an anchor. Grade such rows with `recalledFactIds: []`.
For overflow rows the selection is only planned and the grade stays null.
The time filter applies to anchor eligibility. Replay processes the visible
history and does not search for a historical version at `queryValidAt`.
Compare usage separately since the read arm can save indexing calls.

#### Compare reranking

Use a dedicated evaluation database and a trusted Score provider. Enabling
this experiment sends the question and candidate texts to the provider
and can incur charges. The 100-question runner requires an explicit
`reranker: true` override, a finite `maxModelCalls`, and a fixed
`resolutionExperiment` of `"write"` or `"read"`. Pass the stored provider
UUID through the runner dependencies. The options parser rejects credentials,
URLs and provider IDs. The offline planner never connects to the provider.

```ts
const run = (reranker: boolean) =>
  runMeasuredMemoryBenchmarkSuite(
    {
      ...options,
      maxModelCalls,
      resolutionExperiment: "write",
      mnemicFlagOverrides: { ...options.mnemicFlagOverrides, reranker },
    },
    { ...deps, rerankerProviderId },
  );
const control = await run(false);
const variant = await run(true);
```

The enabled run resolves the selected credential and revision once before
creating projects. A configuration change takes effect on the next run.
The control skips provider resolution. Both runs use the same RRF settings.
Each eligible pool gets one request before top-five selection. Empty and
below-threshold pools cost no Score calls. A failed ranking aborts evaluation
before answering that question, even when online retrieval would fall back
to RRF. Earlier writes and usage records can remain.

The enabled arm records `rerankerProfile` (provider ID, revision and model).
JSON reports include `rerankCalls` for that arm, including any ranking
before answer context overflow. A zero count means no question exercised
the model. When comparing another switch with reranking on, keep the same
provider and revision in both arms. Use the per-arm profile to identify
the provider and the retrieval traces to inspect ranks and scores.

#### Compare salience decay

Keep `resolutionExperiment` fixed at `"write"` or `"read"` across both runs.
Use fresh evaluation projects with identical question IDs, models, budgets
and seed. For example, use the following options with the measured runner.

```ts
const run = (decay: boolean) =>
  runMeasuredMemoryBenchmarkSuite(
    {
      ...options,
      resolutionExperiment: "write",
      mnemicFlagOverrides: { ...options.mnemicFlagOverrides, decay },
    },
    deps,
  );
const control = await run(false);
const variant = await run(true);
```

The planner, standalone Mnemic runner and six-method suite share the
[Survival decay policy](#survival-decay). Only the enabled arm records
`decayProfile: "idle-30d-v1"`. A stored enabled flag alone cannot choose
the policy. Set `decay: false` for the control even on a database where
the flag is enabled. RRF rejects reinforcement in both runs.

At each session cutoff, all probes for that project share the same salience
projection time, 30 days after the database clock sampled at the end of
writeback. Their effective dates stay independent. For example, the
historical and after-correction questions share a cutoff but retain their
January 15 and February 5 query dates when time filtering is enabled.

Grade each run as usual. The report, ablation and matrix retain the policy
identifier alongside the enabled arm's flags. Review rejects missing,
unknown and contradictory policy identifiers. Interpret the contribution
as the effect of weighting RRF scores by projected salience with these
illustrative parameters. Verify accuracy with graded answers before drawing
conclusions about the half-lives.

#### Read-time reinforcement

Run the control with `mnemicFlagOverrides: { read_time_reinforcement: false }`
and the variant with `mnemicFlagOverrides: { read_time_reinforcement: true }`.
Keep any other overrides identical. Use fresh evaluation projects for both runs.
Both the synthetic benchmark and [Survival](#survival-reinforcement) default
to off even if the stored flag or `MNEMIC_READ_REINFORCE` enables reinforcement.

With the switch on, each selected belief gains 0.05 salience up to 1.
This happens before the answer budget check, so a context overflow can
still change salience. Retrieval abstention leaves it unchanged. Reads
leave confidence, importance and evidence counts unchanged.

Only this comparison adds `selectionExposure.control` and
`selectionExposure.variant`. Each reports the number of questions with
at least one selection (`questionsWithSelections`), total selected versions
across questions (`versionSelections`) and selections beyond the first
for each version (`repeatVersionSelections`). For example, selecting the
original version once and its replacement twice gives three selections
and one repeat. These counts describe retrieval. Salience can already be
at the cap, and the current synthetic ranking does not use it. The counts
alone cannot establish a feedback effect or a gain in answer quality.

### Build a module contribution matrix

Use `eval:benchmark-matrix` to compare several switches against a shared
control. It reads one compact, graded submission per line, accepting both
measured and standalone inputs from the [single-switch comparison](#compare-a-single-benchmark-switch).
Keep these files private. The command checks each review against its run
and recomputes the scores offline. It does not accept previously computed
scores.

For example, prepare five independent runs with the same questions, models,
seed, budgets, baseline settings and control flags. For the first three runs,
omit `resolutionExperiment`. Disable only the named switch in each variant.
Use the write and read experiments above for the last two runs.

```sh
cat control.json vector-off.json gate-off.json write.json read.json |
  pnpm --filter @mnemic/server --silent run eval:benchmark-matrix > matrix.json

jq -r '.groups[] | .profile as $p | .variants[] |
  [$p, .flag, .metrics.conflictResolutionAccuracy.contributionPercentagePoints |
    if . == null then "unmeasured" else . end] | @tsv' matrix.json
```

The first submission for each profile becomes its control. Each included
profile needs at least one variant. The example produces two groups.

| Profile   | Control        | Switches compared against that control |
| --------- | -------------- | -------------------------------------- |
| `default` | `control.json` | `retrieval_vector`, `memory_gate`      |
| `rrf-v1`  | `write.json`   | `read_time_resolution`                 |

Use fresh projects and traces for every submission. Controls must match on
effective flags, even across profiles. Revisions may differ. Each variant
must change exactly one flag relative to its own control. A switch can
appear only once across the report. To cover all ten switches, use seven
default variants, three RRF variants and the two controls. Compare read-time
resolution, decay and reranking separately against `write.json` with decay
and reranking disabled. Use the same finite call limit throughout.

Each group lists its control once. Each variant retains the six paired
metrics and signed effects. Measured pairs compare `usageDelta` and,
when available, `usageDeltaByStage` against that profile's control.
Compare effects within their profile. Do not add
effects or count the shared control's usage once per variant.
`missingFlags` lists supported switches absent from
the input. `unsupportedFlags` is empty for the current ten switches.
Neither list implies a zero effect.

Each line may contain up to 8 MiB of UTF-8 before the LF. A final newline
is optional. Blank lines, invalid submissions, mismatched settings or
extra arguments cause exit 1 with `INVALID_MEMORY_BENCHMARK_MATRIX` and no
partial report. Check `missingFlags` before treating a report as complete.

## Run Mnemic on the synthetic questions

Use `runBenchmarkMnemic` in `apps/server/scripts/benchmark-mnemic.ts`
with a dedicated migrated evaluation database and no background workers.
For example, pass the same stateless answer and token-counting adapter
used for the five baselines:

```ts
const report = await runBenchmarkMnemic(
  {
    inputTokenBudget: 4096,
    questionIds: ["database-before-correction", "database-after-correction"],
    generationModel,
    embeddingModel,
    extractionModel,
    seed: 12,
    maxModelCalls: 30,
    mnemicFlagOverrides: { retrieval_time: true },
  },
  { db, masterKey, providerName, factory, answerModel },
);
```

Omit `questionIds` for all 100 questions. Adjust the example's call
limit before scaling up. Configure the extraction and embedding slots,
answer adapter and seed to match the declared versions and settings.
The runner records these labels without configuring a provider. Live
adapters can incur charges.

Each selected project gets fresh database state. The runner writes each
original message once through the latest required session, waiting for
extraction before retrieval. It runs questions in order of their visible
history and returns rows in dataset order. In particular, the unrecorded
detail probe runs before deletion even though the export lists it last.
Questions and answers never enter the replayed history.

The session cutoff controls what the system has learned. The runner uses
normal database admission times. With `retrieval_time` enabled, dated
questions pass `queryValidAt` to retrieval. Undated questions use the
server clock. The time filter checks the current version only, so a
historical probe can receive no memory after a correction. Keep that
outcome when grading. The runner never substitutes a gold fact.

The run accepts the [Survival overrides](#run-both-methods-together)
and [explicit reranking](#compare-reranking). Set `reranker: false` for
the control if the stored flag is on. A stored true value alone fails
before replay. The run pins one effective snapshot. `maxModelCalls` covers
extraction, indexing, query embeddings, Score and answer calls. It excludes work inside
the answer adapter and tokenizer. Exhaustion stops the run with
`BENCHMARK_MODEL_CALL_BUDGET_EXHAUSTED`. Earlier writes can remain.

Save the answer artifact with its project IDs, retrieval trace IDs,
selected version IDs and aligned dataset evidence IDs. A context overflow
retains the planned selection and skips generation. Grade actual answers
and inspect the writes in the evaluation database using the
[metric rubric](metrics.md#annotation-protocol). Prepare the separately
graded Mnemic input for [bundling](#bundle-the-reviewed-runs). Retrieval
abstention alone does not determine an answer grade.

## Run all five memory baselines

Call `runMemoryBaselineSuite(options, model)` from
`apps/server/scripts/context-baselines.ts` to execute no memory, sliding
window, full context, ordinary vector memory, and Mem0-style memory on
the same `mnemic-synthetic-v1` questions.

Supply one model adapter with `countInputTokens`, `answer`, `embed`,
`extract`, and `classify`. Pass a shared `inputTokenBudget`,
`windowSessionCount`, `topK`, and `candidateLimit`. Use `questionIds`
to select a smoke set or omit it to run all 100 questions. The suite
records `generationModel`, `embeddingModel`, `mem0ExtractionModel`,
`mem0ClassificationModel`, and `seed` from the options. Configure
the adapter to match these recorded settings before starting the run.

Save the returned JSON as the answer artifact. It contains five rows per
selected question, with the original session or Mem0 memory references,
the complete prompt's token count, and the answer or overflow status.
Use `writeReplay` to inspect Mem0 decisions and their source sessions.
An adapter error rejects the suite without returning a partial artifact.

Generate an offline annotation draft from that artifact:

```sh
pnpm --filter @mnemic/server --silent run eval:baseline-review \
  < baseline-suite.json > baseline-review.json
```

Before producing a draft, the reviewer replays each project's Mem0
decisions in order. ADD must use a fresh ID across the run, including
after deletion. UPDATE and DELETE require an active ID in that project.
NOOP leaves the index unchanged. After every session, the recorded
memories must match the active IDs, texts and source sessions exactly,
even when no question uses that snapshot. Memory order may vary.

Bundle and report generation repeat this check. If it fails, check the
original suite export before grading. Replay verifies internal consistency
only. It cannot reproduce candidate rankings without embeddings or prove
that the classifier made the recorded decisions.

Each row includes the recorded answer or overflow status and the frozen
question and reference answer. `sourceSessions` contains the selected
original messages for the context and vector baselines. For Mem0 it
identifies the original sessions behind the retrieved memory texts in
`memories`, resolved at the question's cutoff. On overflow these fields
describe the planned context. The `annotation` is null because the model
did not receive that context or return an answer.

Fill `observed` and `recalledFactIds` in each answered row's annotation
using the [metric rubric](metrics.md). Review the recorded Mem0 ADD,
UPDATE and DELETE operations in `mem0Writes` and fill each write label.
NOOP contributes no write. Use an empty fact list when no memory was
delivered. Leave overflow annotations null and keep the original row
order, write order and all other fields unchanged.

### Bundle the reviewed runs

Save the completed draft as `baseline-review.json`. Keep the original
`baseline-suite.json` for verification. Prepare `mnemic-run.json` with
the Mnemic run's own `datasetId`, `generationModel`, `seed` and
`annotations` (the [eval:memory input](metrics.md#input-example)).
The three settings and the graded question set must match the suite.

Use `jq` to assemble the inputs for the offline command:

```sh
jq -s '{suite: .[0], review: .[1], mnemic: .[2]}' \
  baseline-suite.json baseline-review.json mnemic-run.json |
  pnpm --filter @mnemic/server --silent run eval:baseline-bundle > comparison-input.json

pnpm --filter @mnemic/server --silent run eval:compare < comparison-input.json
pnpm --filter @mnemic/server --silent run eval:scale < comparison-input.json
```

To include measured usage, add `, usage: .[3]` inside the `jq` object
and pass `usage.json` as the fourth file. Key that file by method ID.
Each entry supplies the [comparison usage fields](metrics.md#compare-baseline-runs)
`totalTokens` and `estimatedCost`. Omitted methods receive nulls. The
prompt token counts alone cannot establish whole-run usage.

The command regenerates the draft from the suite and checks every field
apart from the three editable grades and mappings. It validates these
against the scoring contract. It cannot verify human judgments or the
origin of the supplied files. The bundle contains annotations and usage
without answer or evidence text. Only Mem0 and Mnemic supply semantic
write labels. The other methods have empty write lists.

Full-context overflow IDs carry through to both reports. If any other
method overflowed, keep that result separately and rerun on a common
question set. The command rejects incomplete comparisons, changed
evidence and invalid grades with `INVALID_MEMORY_BASELINE_BUNDLE`.
The combined input limit is 8 MiB of UTF-8 JSON. No model or database
connection is required.

## Context baselines

`runContextBaselines` in `apps/server/scripts/context-baselines.ts` executes
three baselines over the versioned dataset. It takes an input token budget,
a sliding window size in sessions, and an optional list of question IDs.
Omitting the list selects all 100 questions. Each question runs independently
in dataset order and uses the same system instruction and original question.

| Baseline       | History supplied to the adapter                      |
| -------------- | ---------------------------------------------------- |
| No memory      | No sessions                                          |
| Sliding window | The last N visible sessions in chronological order   |
| Full context   | Every original message in the visible session prefix |

Supply one stateless model adapter for the run. Its `countInputTokens`
method must count the entire request using the serving model's message
format and tokenizer. Set `inputTokenBudget` after reserving the desired
output space and any provider overhead. Its `answer` method receives the
same messages. Gold labels and answers from earlier calls stay outside
the request.

The report records the dataset ID, budget, window size and one row per
question and baseline. A row includes the question ID, session IDs, counted
input tokens and the returned answer. If the request exceeds the budget,
the row is marked `context-overflow` and generation is skipped. An adapter
failure rejects the run. Preserve the model version and generation
parameters alongside the eventual report.

Offline tests execute all three paths with an injected adapter. The runner
prepares answer artifacts for later grading.

## Vector memory baseline

`runVectorMemoryBaseline` uses the same dataset, prompts, input budget and
answer adapter as the context baselines. Set `topK` to the maximum number
of retrieved sessions and supply an `embed(text)` method with a consistent
model and vector dimension.

Each question is embedded once. The runner embeds each visible session's
original message text, joined with newlines, and caches the result within
the run. Candidate sessions belong to the question's project and visible
prefix. It selects up to `topK` sessions by descending cosine similarity,
breaking ties by source order. The selected sessions are passed to the
answer adapter in chronological order. The row records their IDs and uses
the same `context-overflow` behavior as the other baselines.

The index stores original sessions, including previous choices and their
withdrawal messages. It performs no fact extraction or conflict resolution.
Keep the embedding model version and `topK` with the evaluation artifacts.
The [saved provider runner](#run-with-a-saved-provider) supplies this adapter and records usage.

## Mem0-style write baseline

`runMem0WriteBaseline` in `apps/server/scripts/mem0-write-baseline.ts` replays
each project's sessions into an independent active memory index. It follows
the extraction, candidate retrieval and operation loop from
[Mem0 §2.1](https://arxiv.org/html/2504.19413v1#S2.SS1). This benchmark
implementation supplies one session at a time to the extractor. The
classifier decides whether a candidate fact merits an update.

Set `candidateLimit` to the maximum number of existing memories supplied
to the classifier. The injected adapter receives each session's original
message texts in order and extracts candidate facts as strings. For each
fact, the runner embeds it, retrieves the nearest active facts by cosine
similarity and calls `classify(fact, candidates)`. Candidates contain only
memory IDs and text. Gold labels stay with the evaluator.

| Classifier result                   | Effect                                                         |
| ----------------------------------- | -------------------------------------------------------------- |
| `{ operation: "ADD" }`              | Store the extracted fact under a new ID.                       |
| `{ operation: "UPDATE", targetId }` | Replace the selected fact and its embedding under the same ID. |
| `{ operation: "DELETE", targetId }` | Remove the selected fact from the active index.                |
| `{ operation: "NOOP" }`             | Leave the active index as it is.                               |

Update and deletion targets must appear in the retrieved candidate set.
The runner validates adapter results and rejects malformed facts or
decisions. Each decision takes effect before processing the next fact.

The write report stores decisions and a snapshot of active memories after
each session. The active index only holds current facts during the replay.
The snapshots belong to the offline evaluation artifact.

### Answering benchmark questions

`runMem0Baseline` in `apps/server/scripts/context-baselines.ts` combines the
write and answer adapters. It takes `candidateLimit` for write-time lookup,
`topK` for question retrieval, `inputTokenBudget`, and optional
`questionIds`. Set the generation and embedding models consistently with
the other baselines.

For each question, replay advances only as far as `untilSessionId`. The
runner reuses earlier cutoff snapshots when the dataset order revisits
them. It ranks active facts at the question's cutoff by cosine similarity
and sends their texts through the shared answer prompt. The effective time
in the question is part of that prompt. Updates replace earlier fact text
in the active index, so historical questions can expose gaps in that
baseline.

Each row records the cutoff, selected memory IDs and their source session
IDs. Resolve the memory IDs against that cutoff's snapshot in
`writeReplay` to recover the exact selected facts. The shared token budget
still applies. A `context-overflow` row records the planned selection and
skips generation, so its memories were not delivered. Use the
[saved provider runner](#run-with-a-saved-provider) for measured runs.
Grade the answers before comparing quality.
